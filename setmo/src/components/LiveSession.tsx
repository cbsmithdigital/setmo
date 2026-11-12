"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ConversationProvider, useConversation } from "@elevenlabs/react";
import { Icon } from "@/components/ui/Icon";
import { LeadCard } from "@/components/LeadCard";
import { mmss } from "@/lib/format";
import { detectMicBrowser, MIC_HELP, type MicBrowser } from "@/lib/mic-help";
import type { LeadCard as LeadCardData } from "@/lib/realism/lead-card";

// pre      → the lead card, before dialing
// live     → on the call
// dropped  → the call cut out (or the page was reopened mid-call)
// wrap     → scoring
type Phase = "pre" | "live" | "dropped" | "wrap" | "unscored" | "error";

type Prep = {
  status: "loading" | "ready" | "unavailable";
  card: LeadCardData | null;
  choiceLabel: string | null;
  difficulty: string | null;
  offer: string | null;
  callback: boolean;
};

const DIFFICULTY_LABEL: Record<string, string> = { ADAPTIVE: "adaptive", WARM: "warm lead", TOUGH: "tough lead" };

// --- animated voice bars ---
function Waveform({ active, bars = 44 }: { active: boolean; bars?: number }) {
  // Deterministic per-bar delay seeds (stable across renders + hydration-safe).
  const seeds = useMemo(
    () => Array.from({ length: bars }, (_, i) => 0.2 + ((i * 37) % 80) / 100),
    [bars]
  );
  return (
    <div className="wf">
      {seeds.map((seed, i) => (
        <i
          key={i}
          style={{
            height: active ? undefined : 14,
            animation: active ? `wf 1.1s ${(seed * 0.9).toFixed(2)}s ease-in-out infinite` : "none",
            opacity: active ? 1 : 0.4,
          }}
        />
      ))}
      <style>{`@keyframes wf{0%,100%{height:16px}50%{height:78px}}`}</style>
    </div>
  );
}

/** Phones and tablets: speaker echo and mic-permission help are worded for them.
 *  Read once — the device doesn't change under a call. */
type Device = { touch: boolean; ios: boolean; android: boolean };
const NO_DEVICE: Device = { touch: false, ios: false, android: false };
let deviceCache: Device | null = null;
function readDevice(): Device {
  if (!deviceCache) {
    const ua = navigator.userAgent;
    const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const android = /Android/i.test(ua);
    deviceCache = { touch: ios || android || window.matchMedia("(pointer: coarse)").matches, ios, android };
  }
  return deviceCache;
}
const noSubscribe = () => () => {};
function useDevice(): Device {
  return useSyncExternalStore(noSubscribe, readDevice, () => NO_DEVICE);
}

/** Ask for the microphone again, right on the page (no reload). "blocked" only
 *  for a refusal; any other mic problem is left for the call start to report, as
 *  it always has. A granted stream is returned to be held until the call is up. */
async function askForMic(): Promise<{ blocked: true; stream: null } | { blocked: false; stream: MediaStream | null }> {
  if (!navigator.mediaDevices?.getUserMedia) return { blocked: false, stream: null };
  try {
    return { blocked: false, stream: await navigator.mediaDevices.getUserMedia({ audio: true }) };
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    if (name === "NotAllowedError" || name === "SecurityError") return { blocked: true, stream: null };
    return { blocked: false, stream: null };
  }
}

/** Set when the call runs inside a partner's app (an iframe on another site):
 *  requests carry the frame token instead of a login, the results show in place,
 *  nothing navigates to SetMo's own pages, and the parent page hears about each
 *  step. */
export type EmbedOptions = {
  token: string;
  /** Tell the partner's page what happened (postMessage). */
  notify: (type: string, data?: Record<string, unknown>) => void;
  /** The scored result is ready — show it in place. */
  onScored: (result: unknown) => void;
  /** The parent page asked to end the call. */
  endSignal?: number;
};

function SessionInner({
  sessionId,
  serviceLabel,
  remainingMinutes,
  embed,
}: {
  sessionId: string;
  serviceLabel: string;
  remainingMinutes: number;
  embed?: EmbedOptions;
}) {
  const router = useRouter();
  const device = useDevice();
  // Every request to SetMo for this call: a login cookie normally, the frame
  // token when embedded.
  const embedToken = embed?.token;
  const api = useCallback(
    (path: string, init: RequestInit = {}) =>
      fetch(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...(embedToken ? { authorization: `Bearer ${embedToken}` } : {}) } }),
    [embedToken]
  );
  const notifyRef = useRef(embed?.notify);
  const scoredRef = useRef(embed?.onScored);
  useEffect(() => {
    notifyRef.current = embed?.notify;
    scoredRef.current = embed?.onScored;
  });
  const notify = useCallback((type: string, data?: Record<string, unknown>) => notifyRef.current?.(type, data), []);
  // Where "Back" goes: SetMo's practice page, or (embedded) nowhere — the partner's app owns the way out.
  const leave = useCallback(() => {
    if (embedToken) notify("close");
    else router.push("/practice");
  }, [embedToken, notify, router]);
  // A scored call: SetMo's results page, or (embedded) the results in place.
  // Once only — two overlapping polls can both see the score land.
  const resultsShownRef = useRef(false);
  const showResults = useCallback(
    async (data?: unknown) => {
      if (resultsShownRef.current) return;
      resultsShownRef.current = true;
      if (!embedToken) {
        router.push(`/results/${sessionId}`);
        return;
      }
      let result = data;
      if (!result) {
        const res = await api(`/api/sessions/${sessionId}/result`, { cache: "no-store" }).catch(() => null);
        const body = res && res.ok ? await res.json().catch(() => null) : null;
        result = body?.status === "scored" ? body.result : null;
      }
      if (result) {
        notify("results.ready");
        scoredRef.current?.(result);
      } else {
        resultsShownRef.current = false;
      }
    },
    [embedToken, router, sessionId, api, notify]
  );
  const [phase, setPhase] = useState<Phase>("pre");
  const [secs, setSecs] = useState(0);
  const [muted, setMuted] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [micBlocked, setMicBlocked] = useState(false);
  // "Try again" asked and the browser still said no.
  const [micStillBlocked, setMicStillBlocked] = useState(false);
  // The microphone "Try again" was granted, held until the call is up (or isn't
  // coming), so the voice SDK's own request finds the grant still live. Safari
  // can ask again once every track of a grant is stopped.
  const heldMicRef = useRef<MediaStream | null>(null);
  const releaseHeldMic = useCallback(() => {
    heldMicRef.current?.getTracks().forEach((t) => t.stop());
    heldMicRef.current = null;
  }, []);
  useEffect(() => releaseHeldMic, [releaseHeldMic]);
  const [wrapNote, setWrapNote] = useState("Grading your skills and writing your feedback.");
  const [personaName, setPersonaName] = useState<string | null>(null);
  const [prep, setPrep] = useState<Prep>({ status: "loading", card: null, choiceLabel: null, difficulty: null, offer: null, callback: false });
  const [showCard, setShowCard] = useState(false);
  const [busy, setBusy] = useState(false);
  // How the call ended matters: a hang-up by the lead goes to feedback, a drop
  // offers a callback. The user's own End is told apart from both.
  const endingRef = useRef(false);
  const connectedRef = useRef(false);
  const phaseRef = useRef<Phase>("pre");
  const conversationIdRef = useRef<string | null>(null);
  // Phase changes go through here so the SDK's callbacks always see the current one.
  const go = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  // The results wait on this: until the call is reported ended, a call that
  // dropped looks like it can still be called back, and its results would hold
  // the lead's answers back.
  const endedRef = useRef<Promise<void> | null>(null);
  const reportEnded = useCallback(() => {
    notify("call.ended");
    endedRef.current = api(`/api/sessions/${sessionId}/ended`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: conversationIdRef.current ?? undefined }),
    }).then(
      () => {},
      () => {} /* the webhook is authoritative regardless */
    );
    return endedRef.current;
  }, [sessionId, api, notify]);

  const conversation = useConversation({
    micMuted: muted,
    onConnect: ({ conversationId }) => {
      releaseHeldMic();
      connectedRef.current = true;
      conversationIdRef.current = conversationId;
      notify("call.started");
      // Tell the server the call really connected: a drop from here on is a
      // "call them back", not a retry of the same session.
      void api(`/api/sessions/${sessionId}/live`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId }),
      }).catch(() => {});
    },
    onDisconnect: (details) => {
      releaseHeldMic();
      if (endingRef.current || phaseRef.current !== "live") return;
      const timeUp = details.reason === "error" && details.context?.type === "max_duration_exceeded";
      if (details.reason === "agent" || timeUp) {
        // The lead hung up, or the call hit its time limit — that's the end of
        // the rep: score it.
        endingRef.current = true;
        go("wrap");
        void reportEnded();
      } else if (details.reason === "error" && connectedRef.current) {
        // Cut out mid-call. (A call that never connected is an error, below.)
        notify("call.dropped");
        go("dropped");
      }
    },
    onError: (msg: string, ctx?: unknown) => {
      releaseHeldMic();
      if (endingRef.current) return;
      // Mid-call errors from the voice service don't end the call (the socket
      // stays up); a real drop arrives through onDisconnect above.
      if (connectedRef.current && phaseRef.current === "live") return;
      const name = (ctx as { name?: string } | undefined)?.name;
      if (name === "NotAllowedError" || name === "SecurityError" || /permission|not ?allowed|denied/i.test(String(msg))) {
        setMicBlocked(true);
        setErrMsg("SetMo couldn't use your microphone.");
        notify("mic.denied");
      } else {
        setErrMsg(typeof msg === "string" && msg ? msg : "The call hit an error.");
        notify("error", { message: typeof msg === "string" ? msg : "The call hit an error." });
      }
      go("error");
    },
  });

  const status = conversation.status;
  const speaking = conversation.isSpeaking;

  // The lead card: composed once for this session, then the same person every
  // time the page opens.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api(`/api/sessions/${sessionId}/prepare`, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (data.finished) {
          if (data.status === "SCORED") {
            if (embedToken) void showResults();
            else router.replace(`/results/${sessionId}`);
          } else if (data.status === "COMPLETED") go("wrap");
          else {
            setErrMsg("This call didn't go through.");
            go("error");
          }
          return;
        }
        setPrep({
          status: res.ok && data.ready ? "ready" : "unavailable",
          card: data.card ?? null,
          choiceLabel: data.choiceLabel ?? null,
          difficulty: data.difficulty ?? null,
          offer: data.offer ?? null,
          callback: Boolean(data.callback),
        });
        if (data.card?.name) setPersonaName(data.card.name);
        if (res.ok && data.ready) notify("lead.ready");
        else if (!res.ok) notify("error", { message: data.error ?? "Couldn't load the lead." });
        if (data.interrupted) go("dropped");
      } catch {
        if (!cancelled) setPrep((p) => ({ ...p, status: "unavailable" }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, router, go, api, embedToken, showResults, notify]);

  // elapsed timer while live
  useEffect(() => {
    if (phase !== "live") return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [phase]);

  // (The screen stays on during a call: the voice SDK holds a wake lock for the
  // length of the session.)

  // poll for the scored result while wrapping up
  useEffect(() => {
    if (phase !== "wrap") return;
    let tries = 0;
    const poll = setInterval(async () => {
      tries++;
      try {
        await endedRef.current;
        const res = await api(`/api/sessions/${sessionId}/result`, { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          if (data.status === "scored") {
            clearInterval(poll);
            void showResults(data.result);
            return;
          }
          if (data.status === "failed") {
            clearInterval(poll);
            setErrMsg(
              data.reason === "no-transcript"
                ? "This call never reached us, so there's nothing to score. It didn't use any of your tokens."
                : "Something went wrong scoring this call, and retrying didn't fix it. It didn't use any of your tokens."
            );
            notify("call.failed", { reason: data.reason ?? "scoring" });
            go("unscored");
            return;
          }
        }
      } catch {
        /* keep polling */
      }
      if (tries > 72) {
        clearInterval(poll);
        setWrapNote(
          embedToken
            ? "This one's taking longer than usual. We'll keep at it — your results will come through shortly."
            : "This one's taking longer than usual. We'll keep at it — the result will be on your dashboard, and on your phone if notifications are on."
        );
      }
    }, 2500);
    return () => clearInterval(poll);
  }, [phase, sessionId, go, api, showResults, notify, embedToken]);

  const startCall = useCallback(async () => {
    setErrMsg(null);
    setMicBlocked(false);
    setBusy(true);
    try {
      const res = await api(`/api/sessions/${sessionId}/connect`, { method: "POST" });
      const cfg = await res.json();
      if (!res.ok) {
        releaseHeldMic();
        setErrMsg(cfg.error ?? "Couldn't connect the call.");
        notify("error", { message: cfg.error ?? "Couldn't connect the call.", status: res.status });
        go("error");
        return;
      }
      if (!cfg.configured) {
        releaseHeldMic();
        // A setter should never read a developer message. This happens when a
        // call type has no voice agent wired up yet.
        setErrMsg("This call type isn't ready yet — we've been told. Your minutes weren't used.");
        go("error");
        return;
      }
      setPersonaName(cfg.personaName ?? null);
      endingRef.current = false;
      connectedRef.current = false;
      conversationIdRef.current = null;
      conversation.startSession({
        signedUrl: cfg.signedUrl,
        connectionType: "websocket",
        dynamicVariables: cfg.dynamicVariables,
        userId: cfg.setterId,
        ...(cfg.systemPrompt || cfg.voiceId
          ? {
              overrides: {
                ...(cfg.systemPrompt ? { agent: { prompt: { prompt: cfg.systemPrompt }, firstMessage: cfg.firstMessage } } : {}),
                ...(cfg.voiceId ? { tts: { voiceId: cfg.voiceId } } : {}),
              },
            }
          : {}),
      });
      setSecs(0);
      setShowCard(false);
      go("live");
    } catch {
      releaseHeldMic();
      setErrMsg("Couldn't connect the call. Check your connection and try again.");
      go("error");
    } finally {
      setBusy(false);
    }
  }, [conversation, sessionId, go, api, notify, releaseHeldMic]);

  // "Try again" on the blocked-mic screen: ask for the microphone right here.
  // Still refused → stay on the steps, and tell the partner's page as before; no
  // call is set up. Allowed → hold the grant and start the call as usual.
  const retryMic = useCallback(async () => {
    setBusy(true);
    setMicStillBlocked(false);
    const mic = await askForMic();
    if (mic.blocked) {
      setBusy(false);
      setMicStillBlocked(true);
      notify("mic.denied");
      return;
    }
    releaseHeldMic();
    heldMicRef.current = mic.stream;
    await startCall();
  }, [startCall, notify, releaseHeldMic]);

  const endCall = useCallback(async () => {
    endingRef.current = true;
    if (!conversationIdRef.current) {
      try {
        conversationIdRef.current = conversation.getId() || null;
      } catch {
        /* not connected */
      }
    }
    try {
      conversation.endSession();
    } catch {
      /* ignore */
    }
    go("wrap");
    await reportEnded();
  }, [conversation, reportEnded, go]);

  // The partner's page can end the call (its own "End" button, or the trainee
  // leaving the form): same as pressing End here.
  const endSignal = embed?.endSignal ?? 0;
  const lastEndSignal = useRef(endSignal);
  useEffect(() => {
    if (endSignal === lastEndSignal.current) return;
    lastEndSignal.current = endSignal;
    if (phaseRef.current === "live") void endCall();
  }, [endSignal, endCall]);

  // Whatever is left of a dropped call is closed before moving on.
  const closeLeftover = useCallback(() => {
    endingRef.current = true;
    try {
      conversation.endSession();
    } catch {
      /* already gone */
    }
  }, [conversation]);

  // After a drop: the same lead, on a fresh call.
  const callBack = useCallback(async () => {
    closeLeftover();
    setBusy(true);
    try {
      const res = await api(`/api/sessions/${sessionId}/retry`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.sessionId) {
        setErrMsg(data.error ?? "Couldn't call them back. Start a new call from Practice.");
        go("error");
        return;
      }
      router.push(`/session/${data.sessionId}`);
    } catch {
      setErrMsg("Couldn't reach SetMo to call them back — check your connection, then start a new call from Practice.");
      go("error");
    } finally {
      setBusy(false);
    }
  }, [sessionId, router, go, closeLeftover, api]);

  // After a drop: score what happened before it cut out.
  const feedbackOnDrop = useCallback(async () => {
    closeLeftover();
    go("wrap");
    setWrapNote("Scoring what you had before the call dropped.");
    await reportEnded();
  }, [reportEnded, go, closeLeftover]);

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    conversation.setMuted(next);
  }

  // ---------- ERROR ----------
  if (phase === "error") {
    return (
      <Centered>
        <div className="rise" style={{ textAlign: "center", maxWidth: 460 }}>
          <h2 style={{ fontSize: 24, marginBottom: 12 }}>{micBlocked ? "Your microphone is blocked" : "Couldn't run the call"}</h2>
          <p className="muted" style={{ marginBottom: micBlocked ? 16 : 24 }}>{errMsg}</p>
          {micBlocked && <MicHelp />}
          {micBlocked && micStillBlocked && (
            <p role="status" style={{ color: "var(--rose)", fontSize: 14, margin: "-8px 0 16px" }}>
              Your mic is still blocked. Follow the steps above, then try again.
            </p>
          )}
          <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
            {!embedToken && (
              <button className="btn btn-ghost btn-lg" onClick={leave}>
                Back to practice
              </button>
            )}
            {micBlocked && (
              <button className="btn btn-primary btn-lg" onClick={retryMic} disabled={busy}>
                {busy ? "Trying…" : "Try again"}
              </button>
            )}
          </div>
        </div>
      </Centered>
    );
  }

  // ---------- UNSCORED ----------
  if (phase === "unscored") {
    return (
      <Centered>
        <div className="rise" style={{ textAlign: "center", maxWidth: 460 }}>
          <h2 style={{ fontSize: 24, marginBottom: 12 }}>We couldn&apos;t score this call</h2>
          <p className="muted" style={{ marginBottom: 24 }}>{errMsg}</p>
          {!embedToken && (
            <button className="btn btn-primary btn-lg" onClick={leave}>
              Back to practice
            </button>
          )}
        </div>
      </Centered>
    );
  }

  // ---------- WRAP ----------
  if (phase === "wrap") {
    return (
      <Centered>
        <div style={{ textAlign: "center" }} className="rise">
          <div
            style={{
              width: 64,
              height: 64,
              margin: "0 auto 22px",
              borderRadius: "50%",
              border: "3px solid var(--s3)",
              borderTopColor: "var(--purple)",
              animation: "spin .9s linear infinite",
            }}
          />
          <h2 style={{ fontSize: 26, marginBottom: 8 }}>Scoring your call…</h2>
          <p className="muted">{wrapNote}</p>
          <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
        </div>
      </Centered>
    );
  }

  // ---------- DROPPED ----------
  if (phase === "dropped") {
    return (
      <Centered>
        <div className="rise" style={{ textAlign: "center", maxWidth: 480, width: "100%" }}>
          <div className="chip amber" style={{ marginBottom: 16 }}>
            <Icon name="sound" size={13} /> The call cut out
          </div>
          <h2 style={{ fontSize: 26, marginBottom: 10 }}>{personaName ? `Lost ${personaName.split(" ")[0]}` : "The call dropped"}</h2>
          <p className="muted" style={{ marginBottom: 22 }}>
            {embedToken
              ? "Get feedback on what you had before it dropped."
              : "Call them back — same person, and they'll know the line cut out — or get feedback on what you had before it dropped."}
          </p>
          <div className="call-choice">
            {!embedToken && (
              <button className="btn btn-primary btn-lg" onClick={callBack} disabled={busy}>
                <Icon name="mic" /> {busy ? "Calling back…" : "Call them back"}
              </button>
            )}
            <button className={"btn btn-lg " + (embedToken ? "btn-primary" : "btn-ghost")} onClick={feedbackOnDrop} disabled={busy}>
              Feedback on this call
            </button>
          </div>
        </div>
      </Centered>
    );
  }

  // ---------- PRE-CALL ----------
  if (phase === "pre") {
    const diffLabel = DIFFICULTY_LABEL[prep.difficulty ?? ""] ?? "adaptive";
    return (
      <Centered top>
        <div className="rise precall">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center", marginBottom: 16 }}>
            <span className="chip purple">
              {serviceLabel} · {diffLabel}
            </span>
            {prep.choiceLabel && <span className="chip">You picked: {prep.choiceLabel}</span>}
            {prep.callback && <span className="chip amber">Calling back</span>}
          </div>

          {prep.status === "loading" ? (
            <>
              <h1 className="precall-h">Pulling up your lead…</h1>
              <div className="lead-card lead-card-skeleton" aria-busy="true">
                <div className="sk sk-head" />
                <div className="sk" />
                <div className="sk" />
                <div className="sk sk-short" />
              </div>
            </>
          ) : prep.card ? (
            <>
              <h1 className="precall-h">{prep.callback ? `Call ${prep.card.name.split(" ")[0]} back` : "Your next lead"}</h1>
              <LeadCard card={prep.card} offer={prep.offer} />
              <p className="muted precall-hint">
                Not on the card: why they really reached out, and what&apos;s holding them back. That&apos;s what the call is for.
              </p>
            </>
          ) : (
            <>
              <h1 className="precall-h">You&apos;re calling a new lead.</h1>
              <p className="muted precall-hint">
                Stay warm, listen for the real reason they reached out, and lead them to a booked appointment.
              </p>
            </>
          )}

          <p className="precall-mic">
            <Icon name="mic" size={15} />
            {device.touch ? "Headphones work best — on speaker, the lead can hear itself." : "SetMo needs your microphone for this call."}
          </p>
          <div className="call-choice">
            {!embedToken && (
              <button className="btn btn-ghost btn-lg" onClick={leave}>
                Back
              </button>
            )}
            <button className="btn btn-primary btn-lg" onClick={startCall} disabled={busy || prep.status === "loading"}>
              <Icon name="mic" /> {busy ? "Connecting…" : "Allow mic & start call"}
            </button>
          </div>
        </div>
      </Centered>
    );
  }

  // ---------- LIVE ----------
  const active = status === "connected" && !muted;
  return (
    <div className="call-screen">
      <div className="call-top">
        <div className="chip mint" style={{ padding: "7px 14px", fontSize: 13 }}>
          <span className="live-dot" /> {status === "connected" ? "LIVE PRACTICE" : "CONNECTING…"}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {prep.card && (
            <button className={"chip" + (showCard ? " purple" : "")} onClick={() => setShowCard((s) => !s)} aria-expanded={showCard}>
              <Icon name="doc" size={14} /> Lead card
            </button>
          )}
          {!embedToken && (
            <div className="chip">
              <Icon name="clock" size={14} /> {Math.max(0, Math.round(remainingMinutes) * 10).toLocaleString()} tokens left
            </div>
          )}
        </div>
      </div>

      {showCard && prep.card && (
        <div className="call-card-peek">
          <LeadCard card={prep.card} offer={prep.offer} />
        </div>
      )}

      <div className="call-mid">
        <div className="call-glow" />
        <div className="muted" style={{ fontSize: 14, position: "relative" }}>
          {status === "connected" ? "On the call with" : "Calling"} {personaName ?? "a new lead"}
        </div>
        <div className="call-timer">{mmss(secs)}</div>
        <div style={{ maxWidth: 560, width: "100%", position: "relative", margin: "10px 0" }}>
          <Waveform active={active || speaking} />
        </div>
        <div className="call-status">
          <span style={{ width: 8, height: 8, borderRadius: 9, background: "var(--purple-2)", flex: "none" }} />
          <span>
            {muted
              ? "You're muted — unmute to keep talking"
              : speaking
                ? "The lead is speaking…"
                : "Listening — take the lead."}
          </span>
        </div>
      </div>

      <div className="call-controls">
        <button
          className="btn btn-ghost btn-lg"
          onClick={toggleMute}
          style={{
            minWidth: 130,
            background: muted ? "rgba(239,68,68,.14)" : "var(--s3)",
            borderColor: muted ? "rgba(239,68,68,.4)" : "var(--line)",
            color: muted ? "var(--danger-text, #fca5a5)" : "var(--text)",
          }}
        >
          <Icon name="mic" size={18} /> {muted ? "Muted" : "Mute"}
        </button>
        <button className="btn btn-primary btn-lg call-end" onClick={endCall}>
          <span className="end-long">End call &amp; get feedback</span>
          <span className="end-short">End call</span> <Icon name="arrow" />
        </button>
      </div>
    </div>
  );
}

function Centered({ children, top = false }: { children: React.ReactNode; top?: boolean }) {
  return <div className={"call-centered" + (top ? " call-centered-top" : "")}>{children}</div>;
}

// The browser doesn't change under a call: read it once.
let micBrowserCache: MicBrowser | null = null;
function readMicBrowser(): MicBrowser {
  if (!micBrowserCache) micBrowserCache = detectMicBrowser(navigator.userAgent, navigator.maxTouchPoints ?? 0);
  return micBrowserCache;
}
const serverMicBrowser = (): MicBrowser => "other";

/** "How to turn on your mic": the steps for the browser the trainee is in. */
function MicHelp() {
  const help = MIC_HELP[useSyncExternalStore(noSubscribe, readMicBrowser, serverMicBrowser)];
  return (
    <div className="card card-pad" style={{ textAlign: "left", marginBottom: 22, fontSize: 14, color: "var(--text-2)" }}>
      <b style={{ display: "block", color: "var(--text)" }}>How to turn on your mic</b>
      <span className="muted" style={{ display: "block", fontSize: 12.5, marginBottom: 10 }}>
        Steps for {help.label}
      </span>
      <ol style={{ paddingLeft: 20, display: "grid", gap: 6, listStyle: "decimal" }}>
        {help.steps.map((step) => (
          <li key={step}>{withBold(step)}</li>
        ))}
      </ol>
      {help.fallback && <p style={{ marginTop: 10, fontSize: 13 }}>{withBold(help.fallback)}</p>}
    </div>
  );
}

/** "Tap **aA** in the bar" → "Tap <b>aA</b> in the bar". */
function withBold(text: string) {
  return text.split("**").map((part, i) =>
    i % 2 ? (
      <b key={i} style={{ color: "var(--text)" }}>
        {part}
      </b>
    ) : (
      part
    )
  );
}

export function LiveSession(props: {
  sessionId: string;
  serviceLabel: string;
  remainingMinutes: number;
  embed?: EmbedOptions;
}) {
  return (
    <>
      <div className="app-bg" />
      <ConversationProvider>
        <SessionInner {...props} />
      </ConversationProvider>
    </>
  );
}

// The checks before anything costs money, and matching a call to a staff member.
import { fold } from "../mask/text";
import type { CallMeta, CustomerSettings, FilterReason, StaffMatch, StaffMember } from "./types";

/** A phone number's identity: its last 10 digits. */
export const lineKey = (n: string | null | undefined) => (n ?? "").replace(/\D/g, "").slice(-10);

/** Filters, in the order they're cheapest to check. */
export function checkFilters(meta: CallMeta, settings: CustomerSettings, gradedThisMonth: number): { ok: true } | { ok: false; reason: FilterReason } {
  if (meta.durationSeconds < (settings.filters.minSeconds ?? 60)) return { ok: false, reason: "too_short" };
  const lines = settings.filters.lines.map(lineKey).filter(Boolean);
  if (lines.length && !lines.includes(lineKey(meta.practiceLine))) return { ok: false, reason: "not_a_tracked_line" };
  if (settings.filters.newCallersOnly && meta.firstCall === false) return { ok: false, reason: "returning_caller" };
  if (settings.monthlyCap != null && gradedThisMonth >= settings.monthlyCap) return { ok: false, reason: "monthly_cap" };
  return { ok: true };
}

/**
 * Who took the call, in order: the phone system's user id, a line only one
 * person uses, then the first name from the greeting when exactly one person
 * in the office has it. Otherwise nobody: the call goes on the "Who took this
 * call?" list for a manager.
 */
export function matchStaff(meta: CallMeta, greetingFirstName: string | null | undefined, roster: StaffMember[]): StaffMatch {
  const inOffice = meta.officeId ? roster.filter((s) => s.officeId === meta.officeId) : roster;
  const found = (s: StaffMember, how: StaffMatch["how"]): StaffMatch => ({ userId: s.userId, firstName: s.firstName, how });

  if (meta.phoneSystemUserId) {
    const s = roster.find((r) => r.phoneSystemIds.includes(meta.phoneSystemUserId!));
    if (s) return found(s, "phone_user");
  }
  // The phone that picked up first (a desk or someone's own phone), then the practice line.
  for (const l of [meta.answeredLine, meta.practiceLine]) {
    const line = lineKey(l);
    if (!line) continue;
    const hits = inOffice.filter((r) => r.lines.map(lineKey).includes(line));
    if (hits.length === 1) return found(hits[0], "line");
  }
  const name = fold(greetingFirstName ?? "").trim();
  if (name) {
    const hits = inOffice.filter((r) => fold(r.firstName).trim() === name);
    if (hits.length === 1) return found(hits[0], "greeting");
  }
  return { userId: null, firstName: null, how: "none" };
}

/** The calendar month a count belongs to (UTC), e.g. "2026-12". */
export const monthOf = (d: Date) => d.toISOString().slice(0, 7);

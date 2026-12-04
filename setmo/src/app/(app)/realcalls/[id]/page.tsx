import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { hasRealCalls } from "@/lib/realcalls";
import { RealCallsApp } from "@/components/realcalls/RealCallsApp";

export default async function RealCallPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  const on = await hasRealCalls(user);
  return (
    <>
      <div className="topbar">
        <div className="tb-greet">
          <Link className="btn btn-ghost" href="/realcalls" style={{ marginBottom: 12, padding: "7px 14px", fontSize: 13.5 }}>← Real calls</Link>
          <h1>Real call</h1>
        </div>
      </div>
      <div className="content">{on ? <RealCallsApp callId={id} /> : <div className="card card-pad muted">Real calls aren&apos;t turned on for your practice.</div>}</div>
    </>
  );
}

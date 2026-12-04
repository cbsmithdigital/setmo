import { requireUser } from "@/lib/auth";
import { hasRealCalls } from "@/lib/realcalls";
import { RealCallsApp } from "@/components/realcalls/RealCallsApp";

// Real calls: graded real patient calls. The calls load in the browser straight
// from the HIPAA box (with a short-lived pass); this page only checks access.
export default async function RealCallsPage() {
  const user = await requireUser();
  const on = await hasRealCalls(user);
  return (
    <>
      <div className="topbar">
        <div className="tb-greet">
          <h1>Real calls</h1>
          <p>Your practice&apos;s real calls, graded like practice calls. Personal details are masked before any AI reads them.</p>
        </div>
      </div>
      <div className="content">{on ? <RealCallsApp /> : <div className="card card-pad muted">Real calls aren&apos;t turned on for your practice.</div>}</div>
    </>
  );
}

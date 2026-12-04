import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth";
import { resolveAnalyticsRange } from "@/lib/queries";
import { getOfficeSetterDetail } from "@/lib/office";
import { SetterDetailView } from "@/components/office/SetterDetailView";
import { hasRealCalls } from "@/lib/realcalls";

export default async function SetterDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ range?: string; from?: string; to?: string }>;
}) {
  const user = await requireRole("OFFICE_ADMIN", "GROUP_ADMIN", "PLATFORM_ADMIN");
  const { id } = await params;
  const sp = await searchParams;
  // Default = rolling last 30 days, matching the Team page it's drilled from.
  const { key, range, label } = resolveAnalyticsRange({ ...sp, range: sp.range ?? "30d" });
  const t = await getOfficeSetterDetail(user.officeId!, id, range);
  if (!t) notFound();

  // The numbers show either way; the link only for someone who can open real calls.
  const canOpenRealCalls = await hasRealCalls(user);

  return (
    <SetterDetailView
      t={t}
      realCallsHref={canOpenRealCalls ? "/realcalls" : undefined}
      label={label}
      rangeKey={key}
      from={sp.from}
      to={sp.to}
      controlsBasePath={`/office/team/${id}`}
      backHref="/office/team"
      backLabel="Team"
      subtitlePrefix={t.baseline ? "Your free assessment" : undefined}
    />
  );
}

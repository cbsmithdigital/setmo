"use client";

import { useState, useSyncExternalStore } from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Icon, type IconName } from "@/components/ui/Icon";
import { RoleSwitcher } from "@/components/RoleSwitcher";
import { createClient } from "@/lib/supabase/client";
import { TAB_LABEL, tabsFor } from "@/lib/nav-tabs";
import { NotificationsToggle } from "@/components/NotificationsToggle";

type NavItem = { href: string; label: string; icon: IconName; badge?: string; ai?: boolean };

const noSubscribe = () => () => {};
const readStandalone = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

const NAV_SETTER: NavItem[] = [
  { href: "/dashboard", label: "Dashboard", icon: "home" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/progress", label: "Progress", icon: "chart" },
  { href: "/goals", label: "Goals & rewards", icon: "flame" },
  { href: "/trainings", label: "Trainings", icon: "book" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/library", label: "Saved", icon: "doc" },
  { href: "/leaderboard", label: "Leaderboard", icon: "trophy" },
];

const NAV_OFFICE: NavItem[] = [
  { href: "/office", label: "Overview", icon: "home" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/office/team", label: "Team", icon: "team" },
  { href: "/office/live", label: "Live calls", icon: "sound" },
  { href: "/office/goals", label: "Goals & rewards", icon: "flame" },
  { href: "/office/catalog", label: "Service catalog", icon: "target" },
  { href: "/resources", label: "Resources", icon: "book" },
  { href: "/office/billing", label: "Usage & billing", icon: "card" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/library", label: "Saved", icon: "doc" },
  { href: "/office/leaderboard", label: "Leaderboard", icon: "trophy" },
];

const NAV_GROUP: NavItem[] = [
  { href: "/group", label: "Portfolio", icon: "building" },
  { href: "/group/locations", label: "Locations", icon: "pin" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/group/performance", label: "Performance", icon: "chart" },
  { href: "/office/live", label: "Live calls", icon: "sound" },
  { href: "/group/goals", label: "Goals & rewards", icon: "flame" },
  { href: "/resources", label: "Resources", icon: "book" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/group/billing", label: "Billing", icon: "card" },
];

// Multi Practice Admin — oversight of a curated SUBSET of a group's offices.
// Read-only: portfolio + performance + drill-in + coach, scoped to their offices.
// No org billing/goals/invites (those stay with the full DSO admin).
const NAV_MULTIPRACTICE: NavItem[] = [
  { href: "/group", label: "Portfolio", icon: "building" },
  { href: "/group/performance", label: "Performance", icon: "chart" },
  { href: "/office/live", label: "Live calls", icon: "sound" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/resources", label: "Resources", icon: "book" },
];

const NAV_PLATFORM: NavItem[] = [
  { href: "/platform", label: "Overview", icon: "chart" },
  { href: "/platform/accounts", label: "Accounts", icon: "building" },
  { href: "/platform/trainings", label: "Trainings", icon: "video" },
  { href: "/platform/partners", label: "Partners", icon: "team" },
  { href: "/platform/projections", label: "Projections", icon: "bolt" },
  { href: "/platform/audit", label: "Audit log", icon: "shield" },
];
// Super-Admin gets config + admin management on top of the shared platform nav.
const NAV_PLATFORM_SUPER: NavItem[] = [
  ...NAV_PLATFORM,
  { href: "/platform/callcenter", label: "Call centers", icon: "building" },
  { href: "/platform/assessments", label: "Assessments", icon: "check" },
  { href: "/platform/ghl", label: "GHL live calls", icon: "sound" },
  { href: "/platform/config", label: "Configuration", icon: "gear" },
  { href: "/platform/admins", label: "Internal admins", icon: "team" },
];

const NAV_PARTNER: NavItem[] = [
  { href: "/partner", label: "Dashboard", icon: "home" },
  { href: "/partner/team", label: "Team & codes", icon: "team" },
];

// Senior call-center manager (CALL_CENTER_ADMIN) — whole-center depth: team +
// accounts + leaderboard span every pod (the floor pages are role-aware).
const NAV_CALLCENTER: NavItem[] = [
  { href: "/callcenter", label: "Overview", icon: "building" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/callcenter/team", label: "Team", icon: "team" },
  { href: "/callcenter/live", label: "Live calls", icon: "sound" },
  { href: "/callcenter/accounts", label: "Accounts", icon: "target" },
  { href: "/callcenter/leaderboard", label: "Leaderboard", icon: "trophy" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/callcenter/billing", label: "Billing", icon: "card" },
  { href: "/resources", label: "Resources", icon: "book" },
];

// Floor call-center manager (CALL_CENTER_MANAGER) — office-admin parity for their
// pod: team, accounts (served practices, read-only), leaderboard, voice coach.
const NAV_CALLCENTER_FLOOR: NavItem[] = [
  { href: "/callcenter", label: "Overview", icon: "building" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/callcenter/team", label: "Team", icon: "team" },
  { href: "/callcenter/live", label: "Live calls", icon: "sound" },
  { href: "/callcenter/accounts", label: "Accounts", icon: "target" },
  { href: "/callcenter/leaderboard", label: "Leaderboard", icon: "trophy" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/resources", label: "Resources", icon: "book" },
  { href: "/callcenter/billing", label: "Billing", icon: "card" },
];

// Call-center phone AGENTS are setters shared across offices (no single office).
// They get the full setter experience — Progress aggregates across every office
// they call for, and Leaderboard ranks them within their pod + the whole call
// center. (Goals stay off — those are office-scoped rewards.)
const NAV_AGENT: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: "home" },
  { href: "/practice", label: "Practice", icon: "mic" },
  { href: "/progress", label: "Progress", icon: "chart" },
  { href: "/coach", label: "Coach Setty", icon: "chat", ai: true },
  { href: "/trainings", label: "Trainings", icon: "book" },
  { href: "/library", label: "Saved", icon: "doc" },
  { href: "/leaderboard", label: "Leaderboard", icon: "trophy" },
];

const NAV_BY_ROLE: Record<string, NavItem[]> = {
  SETTER: NAV_SETTER,
  OFFICE_ADMIN: NAV_OFFICE,
  GROUP_ADMIN: NAV_GROUP,
  MULTI_PRACTICE_ADMIN: NAV_MULTIPRACTICE,
  PLATFORM_ADMIN: NAV_PLATFORM_SUPER,
  SUPPORT: NAV_PLATFORM,
  PARTNER_ADMIN: NAV_PARTNER,
  PARTNER_MEMBER: [{ href: "/partner", label: "Dashboard", icon: "home" }],
  CALL_CENTER_ADMIN: NAV_CALLCENTER,
  CALL_CENTER_MANAGER: NAV_CALLCENTER_FLOOR,
};

export function Sidebar({
  role,
  name,
  roleLabel,
  initials,
  roles = [],
  demoRoles = [],
  isAgent = false,
  notifications = true,
  realCalls = false,
}: {
  role: string;
  name: string;
  roleLabel: string;
  initials: string;
  roles?: string[];
  demoRoles?: string[];
  isAgent?: boolean;
  /** The phone-notifications switch (off while an admin views as someone). */
  notifications?: boolean;
  /** Real calls are on for this practice: "Live calls" becomes the real-call
   *  screens (calls load from the HIPAA box), and staff get their own. */
  realCalls?: boolean;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const baseNav = isAgent ? NAV_AGENT : NAV_BY_ROLE[role] ?? NAV_SETTER;
  const realCallsItem: NavItem = { href: "/realcalls", label: role === "SETTER" ? "My real calls" : "Real calls", icon: "sound" };
  const nav = !realCalls
    ? baseNav
    : baseNav.some((n) => n.href.endsWith("/live"))
      ? baseNav.map((n) => (n.href.endsWith("/live") ? realCallsItem : n))
      : [...baseNav.slice(0, 2), realCallsItem, ...baseNav.slice(2)];
  // On a phone, the role's most-used screens sit in a bottom tab bar; the rest
  // stay in the menu behind "More" (see nav-tabs.ts).
  const tabHrefs = tabsFor(role, isAgent);
  const tabs = tabHrefs.map((h) => nav.find((n) => n.href === h)).filter((n): n is NavItem => Boolean(n));
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  // Inside the installed app there's no need to offer it.
  const standalone = useSyncExternalStore(noSubscribe, readStandalone, () => true);

  // Highlight only the MOST specific matching item, so index routes like
  // /office don't stay lit when you're on /office/team. Session & results map
  // back to Practice.
  const activeHref = (() => {
    const hrefs = nav.map((n) => n.href);
    const matched = hrefs.filter((h) => pathname === h || pathname.startsWith(h + "/"));
    if ((pathname.startsWith("/session") || pathname.startsWith("/results")) && hrefs.includes("/practice")) {
      matched.push("/practice");
    }
    return matched.sort((a, b) => b.length - a.length)[0] ?? null;
  })();
  const isActive = (href: string) => href === activeHref;

  async function logout() {
    try {
      await fetch("/api/role", { method: "DELETE" });
      await createClient().auth.signOut();
    } catch {
      /* ignore */
    }
    router.push("/login");
  }

  return (
    <>
      {/* mobile top bar (hidden on desktop) */}
      <header className="mobilebar">
        <button className="mobilebar-btn" onClick={() => setOpen(true)} aria-label="Open menu">
          <span /><span /><span />
        </button>
        <Link className="sb-logo" href={nav[0].href} style={{ padding: 0, fontSize: 19 }}>
          <Image src="/setmo-icon.png" alt="" width={26} height={26} style={{ objectFit: "contain" }} />
          <span>Set<span style={{ color: "var(--mint)" }}>Mo</span></span>
        </Link>
      </header>

      {open && <div className="nav-backdrop" onClick={close} />}

      <aside className={"sidebar" + (open ? " open" : "")}>
        <button className="sidebar-close" onClick={close} aria-label="Close menu">
          <Icon name="x" size={20} />
        </button>
        <Link className="sb-logo" href={nav[0].href} onClick={close}>
          <Image src="/setmo-icon.png" alt="" width={34} height={34} style={{ objectFit: "contain" }} />
          <span>
            Set<span style={{ color: "var(--mint)" }}>Mo</span>
          </span>
        </Link>

      <nav className="nav">
        {nav.map((n) => (
          <Link key={n.href} href={n.href} onClick={close} className={"nav-i" + (isActive(n.href) ? " on" : "")}>
            <Icon name={n.icon} />
            {n.label}
            {n.badge && <span className="badge">{n.badge}</span>}
            {n.ai && (
              <span className="badge" style={{ background: "linear-gradient(135deg,#a78bfa,#7c3aed)", color: "#fff" }}>
                AI
              </span>
            )}
          </Link>
        ))}
      </nav>

      <div className="sb-foot">
        {!standalone && (
          <Link href="/install" className="sb-getapp" onClick={close}>
            <Icon name="qr" size={15} /> Get the phone app
          </Link>
        )}
        {notifications && <NotificationsToggle />}
        {roles.length > 1 && <RoleSwitcher roles={roles} demoRoles={demoRoles} activeRole={role} />}
        <div className="sb-user" role="button" tabIndex={0} onClick={logout} title="Sign out">
          <div className="av">{initials}</div>
          <div style={{ minWidth: 0 }}>
            <div className="nm">{name}</div>
            <div className="rl">{roleLabel}</div>
          </div>
          <Icon name="logout" size={16} style={{ marginLeft: "auto", color: "var(--muted)" }} />
        </div>
      </div>
      </aside>

      {/* phone bottom tab bar — hidden on desktop */}
      {tabs.length > 0 && (
        <nav className="tabbar" aria-label="Main">
          {tabs.map((t) => (
            <Link
              key={t.href}
              href={t.href}
              className={"tab" + (isActive(t.href) ? " on" : "") + (t.href === "/practice" ? " tab-primary" : "")}
              aria-current={isActive(t.href) ? "page" : undefined}
            >
              <span className="tab-ic">
                <Icon name={t.icon} size={21} />
              </span>
              <span>{TAB_LABEL[t.href] ?? t.label}</span>
            </Link>
          ))}
          <button
            className={"tab" + (open || (activeHref && !tabHrefs.includes(activeHref)) ? " on" : "")}
            onClick={() => setOpen(true)}
            aria-label="More"
            aria-expanded={open}
          >
            <span className="tab-ic">
              <Icon name="more" size={21} />
            </span>
            <span>More</span>
          </button>
        </nav>
      )}
    </>
  );
}

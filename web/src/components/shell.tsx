import { useEffect, useState, type ReactNode } from "react";
import { LogoTile } from "@/components/primitives";
import { useStaticRender } from "@/lib/render-context";
import { RANGE_LABELS, formatAge, formatDateUTC, isArchiveRange } from "@/lib/format";
import { hrefFor, onLinkClick, useLocation } from "@/lib/router";
import { RANGE_KEYS, type Overview, type RangeInfo } from "@/lib/types";
import { VIEWS, type ViewDefinition } from "@/lib/views";

const readout = (view: ViewDefinition, overview: Overview | undefined) => {
  if (!overview) {
    return undefined;
  }
  if (view.id === "network") {
    const { communitiesOnline, communitiesTotal } = overview.network;
    return {
      short: `${communitiesOnline ?? "–"}/${communitiesTotal}`,
      long: `${communitiesOnline ?? "–"}/${communitiesTotal} communities online`,
    };
  }
  const client = overview.clients.find(({ id }) => id === view.id);
  if (!client) {
    return undefined;
  }
  return {
    short: `${client.communitiesOnline ?? "–"}/${client.communitiesTotal}`,
    long: `${client.communitiesOnline ?? "–"}/${client.communitiesTotal} ${client.communities} online`,
  };
};

function Wordmark() {
  const { range } = useLocation();
  const href = hrefFor("/", range);
  return (
    <a href={href} onClick={onLinkClick(href)} className="flex items-center gap-2.5 rounded-lg">
      <img src="/logos/bitsocial.webp" alt="" width={128} height={128} className="size-7" />
      <span className="font-display text-[17px] font-semibold tracking-[-0.01em] text-ink">
        Bitsocial <span className="font-medium text-ink-2">Stats</span>
      </span>
    </a>
  );
}

function RailNav({ overview }: { overview: Overview | undefined }) {
  const server = useStaticRender();
  const { pathname, range } = useLocation();
  return (
    <nav aria-label="Views">
      <ul className="space-y-1.5">
        {VIEWS.map((view) => {
          const href = hrefFor(view.path, range);
          const active = pathname === view.path;
          const status = readout(view, overview);
          return (
            <li key={view.id}>
              <a
                href={href}
                onClick={onLinkClick(href)}
                aria-current={active ? "page" : undefined}
                className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors ${
                  active
                    ? "border-accent/50 bg-accent/10"
                    : "border-transparent hover:border-line hover:bg-raised"
                }`}
              >
                <LogoTile view={view} />
                <span className="min-w-0">
                  <span
                    className={`block font-display text-[15px] font-semibold ${active ? "text-ink" : "text-ink-2"}`}
                  >
                    {view.label}
                  </span>
                  <span className="tabular block truncate text-xs text-ink-3">
                    {status?.long ?? (server ? "Stats unavailable" : "Loading…")}
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function TabBar({ overview }: { overview: Overview | undefined }) {
  const { pathname, range } = useLocation();
  return (
    <nav
      aria-label="Views"
      className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-rail/90 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 backdrop-blur-md lg:hidden"
    >
      <ul className="mx-auto flex max-w-xl gap-1.5">
        {VIEWS.map((view) => {
          const href = hrefFor(view.path, range);
          const active = pathname === view.path;
          const status = readout(view, overview);
          return (
            <li key={view.id} className="flex-1">
              <a
                href={href}
                onClick={onLinkClick(href)}
                aria-current={active ? "page" : undefined}
                aria-label={status ? `${view.label}, ${status.long}` : view.label}
                className={`flex min-h-14 items-center justify-center gap-2 rounded-xl border px-2 py-1.5 ${
                  active ? "border-accent/50 bg-accent/10" : "border-transparent"
                }`}
              >
                <LogoTile view={view} size="sm" />
                <span className="min-w-0 text-left">
                  <span
                    className={`block font-display text-[13px] font-semibold leading-tight ${active ? "text-ink" : "text-ink-2"}`}
                  >
                    {view.label}
                  </span>
                  <span className="tabular block text-[11px] leading-tight text-ink-3">
                    {status?.short ?? "…"}
                  </span>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

const SOURCE_URL = "https://github.com/bitsocialnet/bitsocial-stats";

function ArchiveLink({ archivedAt }: { archivedAt?: string }) {
  if (archivedAt) {
    return (
      <span className="text-xs font-semibold text-accent">
        Offline archive
        <time dateTime={archivedAt} className="tabular block font-medium text-ink-2">
          {`${archivedAt.slice(0, 10)} UTC`}
        </time>
      </span>
    );
  }
  return (
    <a
      href="/downloads"
      className="inline-flex min-h-10 items-center gap-1.5 rounded-lg text-xs font-semibold text-accent hover:underline lg:text-sm"
    >
      <svg
        className="hidden sm:inline"
        width="16"
        height="16"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M10 2v10m-4-4 4 4 4-4M3 13v3a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-3" />
      </svg>
      Download data
    </a>
  );
}

export function AppShell({
  overview,
  children,
}: {
  overview: Overview | undefined;
  children: ReactNode;
}) {
  const archivedAt = overview?.archived ? overview.generatedAt : undefined;
  return (
    <div className="flex min-h-dvh">
      <aside className="sticky top-0 hidden h-dvh w-[264px] shrink-0 flex-col overflow-y-auto border-r border-line bg-rail px-4 py-5 lg:flex">
        <div className="px-1">
          <Wordmark />
        </div>
        <div className="mt-7">
          <RailNav overview={overview} />
          <div className="mt-3 border-t border-line px-3 pt-2">
            <ArchiveLink archivedAt={archivedAt} />
          </div>
        </div>
        <div className="mt-auto space-y-3 px-1 text-xs leading-relaxed text-ink-3">
          <p>
            {overview?.archived
              ? "You’re viewing saved measurements. This archive does not collect new data."
              : "Measured continuously by the Bitsocial stats monitor, which fetches every listed community and probes each service the apps depend on."}
          </p>
          <p className="flex flex-wrap gap-x-3 gap-y-1">
            <a className="hover:text-ink" href="https://bitsocial.net">
              bitsocial.net
            </a>
            <a className="hover:text-ink" href="https://docs.bitsocial.net">
              Docs
            </a>
            <a className="hover:text-ink" href={SOURCE_URL}>
              Source
            </a>
          </p>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className={`flex flex-wrap items-center justify-between gap-x-2 border-b border-line bg-rail px-4 py-1.5 sm:px-6 lg:hidden ${archivedAt ? "sticky top-0 z-30 min-h-14" : ""}`}
        >
          <Wordmark />
          <div className="flex items-center gap-3 sm:gap-4">
            <ArchiveLink archivedAt={archivedAt} />
            <a className="py-3 text-xs text-ink-3 hover:text-ink" href={SOURCE_URL}>
              Source
            </a>
          </div>
        </header>
        <main className="mx-auto w-full max-w-[1400px] px-4 pb-28 pt-5 sm:px-6 lg:px-8 lg:pb-14 lg:pt-7">
          {children}
          <noscript>
            <p className="mt-6 text-xs text-ink-3">
              {!overview?.archived && "Snapshot view. Reload this page to update the data. "}
              Chart times use the server time zone. Data tables show UTC.
            </p>
          </noscript>
        </main>
      </div>

      <TabBar overview={overview} />
    </div>
  );
}

export function RangePicker() {
  const { pathname, range, community } = useLocation();
  return (
    <nav
      aria-label="Time range"
      className="grid w-[27rem] max-w-full grid-cols-9 rounded-full border border-line bg-panel p-0.5"
    >
      {RANGE_KEYS.map((key) => {
        const selected = key === range;
        const href = hrefFor(pathname, key, community);
        return (
          <a
            key={key}
            href={href}
            aria-label={RANGE_LABELS[key]}
            aria-current={selected ? "true" : undefined}
            onClick={onLinkClick(href, { replace: true, scroll: false })}
            className={`tabular rounded-full py-2.5 text-center font-display text-[13px] font-semibold uppercase transition-colors sm:py-1.5 ${
              selected ? "bg-accent-strong text-white" : "text-ink-2 hover:text-ink"
            }`}
          >
            {key}
          </a>
        );
      })}
    </nav>
  );
}

const useNow = (intervalMs: number) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(interval);
  }, [intervalMs]);
  return now;
};

// The server rebuilds its data every 30 seconds, so data already this old when the page received it
// means the server has stopped refreshing (Prometheus is unreachable) even though it still answers.
// Data that only aged in the page's cache (a hidden tab, a page or range opened again) is not.
const STALE_AFTER_MS = 5 * 60_000;

/** How old the data on screen is (when the server built it), and whether the last refresh failed. */
export function Freshness({
  updatedAt,
  fetchedAt,
  loading,
  error,
}: {
  updatedAt: number | undefined;
  fetchedAt: number | undefined;
  loading: boolean;
  error: string | undefined;
}) {
  const now = useNow(10_000);
  const stale =
    updatedAt !== undefined && fetchedAt !== undefined && fetchedAt - updatedAt > STALE_AFTER_MS;
  let text = "Loading…";
  let tone = "bg-unknown";
  if (error) {
    text = updatedAt
      ? `Refresh failed · data from ${formatAge((now - updatedAt) / 1000)} ago`
      : "Stats are unavailable right now";
    tone = "bg-down";
  } else if (stale) {
    text = `Not updating · data from ${formatAge((now - updatedAt) / 1000)} ago`;
    tone = "bg-partial";
  } else if (updatedAt) {
    text = loading ? "Refreshing…" : `Updated ${formatAge((now - updatedAt) / 1000)} ago`;
    tone = "bg-up";
  }
  return (
    <p className="flex items-center gap-2 text-xs text-ink-3">
      <span className={`size-1.5 rounded-full ${tone}`} aria-hidden="true" />
      {text}
      {updatedAt !== undefined && (
        <time dateTime={new Date(updatedAt).toISOString()} className="text-ink-3">
          {new Date(updatedAt).toISOString().replace("T", " ").slice(0, 16)} UTC
        </time>
      )}
      {/* Announce only failures and recoveries, not the ticking age. */}
      <span className="sr-only" aria-live="polite">
        {error ? "Stats could not be refreshed." : stale ? "Stats have stopped updating." : ""}
      </span>
    </p>
  );
}

export function PageHeader({
  view,
  title,
  description,
  status,
  timeline,
  archivedAt,
}: {
  view?: ViewDefinition;
  archivedAt?: string;
  title: string;
  description: ReactNode;
  status: ReactNode;
  timeline?: RangeInfo;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="flex min-w-0 items-center gap-4">
        {view && <LogoTile view={view} size="lg" />}
        <div className="min-w-0">
          <h1 className="font-display text-[1.75rem] font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-[2rem]">
            {title}
          </h1>
          <p className="mt-1 max-w-[70ch] text-sm text-ink-2">{description}</p>
        </div>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-x-4 gap-y-2">
        {archivedAt ? (
          <p className="tabular text-xs text-ink-2">
            Archive through{" "}
            <time dateTime={archivedAt}>
              {new Date(archivedAt).toISOString().replace("T", " ").slice(0, 16)} UTC
            </time>
          </p>
        ) : (
          status
        )}
        <RangePicker />
      </div>
      {timeline && (archivedAt || isArchiveRange(timeline.key)) && (
        <p className="w-full text-xs leading-relaxed text-ink-2">
          <span className="tabular font-medium text-ink">
            Charts from {formatDateUTC(timeline.start)} to {formatDateUTC(timeline.end)} UTC
          </span>{" "}
          · {archivedAt ? "Totals reflect the archive." : "Totals are current."} Uptime excludes
          gaps in monitoring.
        </p>
      )}
    </header>
  );
}

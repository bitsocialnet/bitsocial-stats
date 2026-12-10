import { useStaticRender } from "@/lib/render-context";
import { useSyncExternalStore, type MouseEvent } from "react";
import type { RangeKey } from "@/lib/types";

// Three fixed routes and a range query parameter: history.pushState plus popstate is all the
// routing this dashboard needs.

const NAVIGATE_EVENT = "stats:navigate";

export const RANGE_KEYS: RangeKey[] = ["6h", "24h", "7d", "14d"];
export const DEFAULT_RANGE: RangeKey = "24h";

const subscribe = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(NAVIGATE_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(NAVIGATE_EVENT, listener);
  };
};

const getLocation = () => `${window.location.pathname}${window.location.search}`;

export function useLocation() {
  const server = useStaticRender();
  const location = useSyncExternalStore(subscribe, getLocation, () => server?.location ?? "/");
  const url = new URL(location, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const pathname = path === "/index.html" ? "/" : path;
  const rangeParam = url.searchParams.get("range");
  const range = RANGE_KEYS.includes(rangeParam as RangeKey)
    ? (rangeParam as RangeKey)
    : DEFAULT_RANGE;
  return { pathname, range, community: url.searchParams.get("community") };
}

export const hrefFor = (pathname: string, range: RangeKey, community?: string | null) => {
  const params = new URLSearchParams();
  if (range !== DEFAULT_RANGE) params.set("range", range);
  if (community) params.set("community", community);
  return `${pathname}${params.size ? `?${params}` : ""}`;
};

export function navigate(href: string, { replace = false, scroll = true } = {}) {
  if (href === getLocation()) {
    return;
  }
  if (replace) {
    window.history.replaceState(null, "", href);
  } else {
    window.history.pushState(null, "", href);
  }
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
  if (scroll) {
    window.scrollTo({ top: 0 });
  }
}

/** Click handler for in-app links that keeps modifier-clicks opening new tabs. */
export const onLinkClick =
  (href: string, options?: { replace?: boolean; scroll?: boolean }) =>
  (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    navigate(href, options);
  };

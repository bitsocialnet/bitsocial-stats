import { createContext, useContext } from "react";

/** Request-local data for the HTML render; never shared between visitors. */
export interface StatsRenderData {
  location: string;
  documents: Record<string, unknown>;
  fetchedAt: number;
}

export const StatsRenderContext = createContext<StatsRenderData | null>(null);
export const useStaticRender = () => useContext(StatsRenderContext);

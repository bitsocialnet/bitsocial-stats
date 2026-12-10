import { renderToString } from "react-dom/server";
import { App } from "@/app";
import { StatsRenderContext, type StatsRenderData } from "@/lib/render-context";

export function renderPage(data: StatsRenderData) {
  return renderToString(
    <StatsRenderContext value={data}>
      <App />
    </StatsRenderContext>,
  );
}

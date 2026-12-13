import { Legend, OfTotal, Panel, Section } from "@/components/primitives";
import { TimeChart, type ChartSeries } from "@/components/time-chart";
import { formatInteger, formatMoment } from "@/lib/format";
import type { ClientSummary, Overview, RangeInfo, Series } from "@/lib/types";
import { clientView } from "@/lib/views";

// Only compare complete network points. Longer ranges can be sampled coarsely, so this
// describes the chart presented to the reader, not a record for every intervening minute.
function ChartHigh({ series, range }: { series: ChartSeries[]; range: RangeInfo }) {
  let high = -Infinity;
  let low = Infinity;
  let highIndex = 0;

  for (let index = 0; index < (series[0]?.values.length ?? 0); index++) {
    const samples = series.map(({ values }) => values[index]);
    const total = samples.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    if (samples.some((value) => value == null)) {
      continue;
    }
    low = Math.min(low, total);
    if (total > high) {
      high = total;
      highIndex = index;
    }
  }
  if (high <= low) return null;
  const seconds = range.start + highIndex * range.step;
  return (
    <p className="mt-3 text-xs text-ink-2">
      Chart high <span className="tabular font-semibold text-ink">{formatInteger(high)}</span>
      {" · "}
      <time dateTime={new Date(seconds * 1000).toISOString()}>{formatMoment(seconds)}</time>
    </p>
  );
}

/** Network activity stacked by client, so the top edge of each chart is the whole network. */
export function NetworkActivity({ data }: { data: Overview }) {
  const { network, clients } = data;
  const clientSeries = (pick: (client: ClientSummary) => Series) =>
    clients.map((client) => ({
      key: client.id,
      label: client.label,
      color: clientView(client.id)?.color ?? "rgb(var(--network))",
      values: pick(client),
    }));
  const charts = [
    {
      title: "Posts in the last 24 hours",
      value: formatInteger(network.postsLastDay),
      series: clientSeries((client) => client.series.postsLastDay),
    },
    {
      title: data.archived ? "Users (7d)" : "Current users",
      value: formatInteger(network.currentUsers),
      series: clientSeries((client) => client.series.currentUsers),
    },
    {
      title: "Communities online",
      value: <OfTotal value={network.communitiesOnline} total={network.communitiesTotal} />,
      series: clientSeries((client) => client.series.communitiesOnline),
    },
    {
      title: "All-time posts",
      value: formatInteger(network.totalPosts),
      series: clientSeries((client) => client.series.totalPosts),
    },
  ];
  const legend = (
    <Legend
      items={clients.map((client) => ({
        label: client.label,
        color: clientView(client.id)?.color ?? "rgb(var(--network))",
      }))}
    />
  );

  return (
    <Section
      id="activity"
      title="Activity"
      description="Stacked by client, so the top edge is the whole network. Posts include threads and replies. User counts include addresses that posted in the preceding 7 days."
    >
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {charts.map(({ title, value, series }) => (
          <Panel key={title} title={title} value={value} legend={legend}>
            <TimeChart label={title} range={data.range} stacked series={series} />
            <ChartHigh series={series} range={data.range} />
          </Panel>
        ))}
      </div>
    </Section>
  );
}

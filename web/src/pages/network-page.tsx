import { BusiestCommunities } from "@/components/busiest-communities";
import { ClientCard } from "@/components/client-card";
import { CommunityTicks } from "@/components/community-ticks";
import { Delta, KpiBand } from "@/components/kpi-band";
import { NetworkActivity } from "@/components/network-activity";
import { PeerNetwork } from "@/components/peer-network";
import { OfTotal } from "@/components/primitives";
import { ServicesSection } from "@/components/services-section";
import { Freshness, PageHeader } from "@/components/shell";
import type { StatsResult } from "@/lib/api";
import { changePeriod, formatCompact, formatInteger, relativeChange } from "@/lib/format";
import type { Overview, RangeKey, Series } from "@/lib/types";
import { LoadState } from "@/pages/load-state";

const sumSeries = (all: Series[]) =>
  (all[0] ?? []).map((_, index) => {
    const values = all
      .map((values) => values[index])
      .filter((value): value is number => value !== null);
    return values.length === all.length ? values.reduce((total, value) => total + value, 0) : null;
  });

function NetworkFigures({ data }: { data: Overview }) {
  const { network, clients } = data;
  const totalSeries = sumSeries(clients.map(({ series }) => series.totalPosts));
  const first = totalSeries[0];
  const last = totalSeries.at(-1);
  const growth = totalSeries.length < 2 || first === null || last == null ? null : last - first;
  const servicesDown = data.services.filter(({ up }) => up === 0);
  const serviceDetail = () => {
    if (network.servicesUp === null || !network.servicesTotal) return "No data";
    if (servicesDown.length) return `Down: ${servicesDown.map(({ label }) => label).join(", ")}`;
    if (network.servicesUp < network.servicesTotal || data.services.some(({ up }) => up === null)) {
      return "Some checks have no data";
    }
    return data.archived ? "All responded" : "All responding";
  };
  const offline =
    network.communitiesOnline === null
      ? null
      : network.communitiesTotal - network.communitiesOnline;

  return (
    <KpiBand
      items={[
        {
          label: "Communities online",
          wide: true,
          value: <OfTotal value={network.communitiesOnline} total={network.communitiesTotal} />,
          detail:
            offline === null
              ? "No data"
              : offline === 0
                ? data.archived
                  ? "All communities were online"
                  : "Every listed community is reachable"
                : `${offline} offline or stale for over ${data.offlineAfterSeconds / 3600} hours`,
          footer: (
            <CommunityTicks
              groups={clients.map(({ id, label, statuses }) => ({ id, label, statuses }))}
            />
          ),
        },
        {
          label: "Posts (24h)",
          value: formatInteger(network.postsLastDay),
          detail: (
            <Delta
              change={relativeChange(sumSeries(clients.map(({ series }) => series.postsLastDay)))}
              range={data.range}
            />
          ),
        },
        {
          label: data.archived ? "Users (7d)" : "Current users",
          value: formatInteger(network.currentUsers),
          detail: (
            <Delta
              change={relativeChange(sumSeries(clients.map(({ series }) => series.currentUsers)))}
              range={data.range}
            />
          ),
        },
        {
          label: "Total posts",
          value: formatCompact(network.totalPosts),
          detail:
            growth === null
              ? "Posts and replies, all time"
              : `${growth >= 0 ? "+" : ""}${formatInteger(growth)} ${changePeriod(data.range)}`,
        },
        {
          label: "Services up",
          value: <OfTotal value={network.servicesUp} total={network.servicesTotal} />,
          detail: serviceDetail(),
        },
      ]}
    />
  );
}

export function NetworkPage({ result, range }: { result: StatsResult<Overview>; range: RangeKey }) {
  const { data, fetchedAt, error, loading, isPrevious } = result;
  const clientNames = data?.clients.map(({ label }) => label).join(" and ") ?? "5chan and Seedit";

  const header = (
    <PageHeader
      timeline={data?.range}
      archivedAt={data?.archived ? data.generatedAt : undefined}
      title="Bitsocial network"
      description={`${data?.network.communitiesTotal ?? "All"} communities across ${clientNames}, plus the services and peer-to-peer infrastructure their apps depend on.`}
      status={
        <Freshness
          updatedAt={data && Date.parse(data.generatedAt)}
          fetchedAt={fetchedAt}
          loading={loading || isPrevious}
          error={error}
        />
      }
    />
  );
  if (!data) {
    return (
      <>
        {header}
        <LoadState error={error} />
      </>
    );
  }

  return (
    <div className={isPrevious ? "opacity-60 transition-opacity" : "transition-opacity"}>
      {header}
      <NetworkFigures data={data} />
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        {data.clients.map((client) => (
          <ClientCard key={client.id} client={client} range={range} timeline={data.range} />
        ))}
      </div>
      <NetworkActivity data={data} />
      <BusiestCommunities data={data} range={range} />
      <PeerNetwork data={data} />
      <ServicesSection data={data} />
    </div>
  );
}

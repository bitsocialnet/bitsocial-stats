import { LogoTile } from "@/components/primitives";
import { formatInteger } from "@/lib/format";
import { hrefFor } from "@/lib/router";
import type { Overview, RangeKey } from "@/lib/types";
import { clientView } from "@/lib/views";

export function BusiestCommunities({ data, range }: { data: Overview; range: RangeKey }) {
  const { busiest, network } = data;
  if (!busiest?.rows.length) return null;
  const highest = busiest.rows[0].postsLastDay;

  return (
    <div className="panel mt-4 px-4 py-2">
      <table className="w-full table-fixed text-right text-[13px]">
        <caption className="sr-only">
          Busiest communities by posts and replies in the last 24 hours. Users are active addresses
          in the last 7 days.
        </caption>
        <thead>
          <tr className="text-xs text-ink-2">
            <th scope="col" className="py-2 text-left font-display text-sm font-semibold text-ink">
              Busiest communities
            </th>
            <th scope="col" className="w-16 font-medium sm:w-2/5">
              Posts 24h
            </th>
            <th scope="col" className="w-16 font-medium sm:w-28">
              Users 7d
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line border-t border-line">
          {busiest.rows.map((row) => {
            const view = clientView(row.clientId);
            if (!view) return null;
            const name = row.title || row.address;
            return (
              <tr key={`${view.id}:${row.address}`} className="tabular">
                <th scope="row" className="pr-2 text-left font-medium">
                  <a
                    href={`${hrefFor(view.path, range, row.address)}#communities`}
                    className="flex min-h-11 items-center gap-2 rounded py-1 text-accent hover:underline"
                    title={name}
                  >
                    <span className="hidden sm:block">
                      <LogoTile view={view} size="sm" />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate">{name}</span>
                      <span className="block text-xs text-ink-2">
                        {view.label}
                        {row.nsfw && " · NSFW"}
                      </span>
                    </span>
                  </a>
                </th>
                <td>
                  <div className="flex flex-col-reverse items-end gap-1 sm:flex-row sm:items-center">
                    <span aria-hidden="true" className="h-1 w-full rounded-full bg-raised">
                      <span
                        className="block h-full rounded-full"
                        style={{
                          width: `${(row.postsLastDay / highest) * 100}%`,
                          background: view.color,
                        }}
                      />
                    </span>
                    <span className="font-semibold text-ink sm:min-w-16">
                      {formatInteger(row.postsLastDay)}
                    </span>
                  </div>
                </td>
                <td className="text-ink-2">{formatInteger(row.currentUsers)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {busiest.reporting < network.communitiesTotal && (
        <p className="border-t border-line pt-2 text-xs text-ink-2">
          {busiest.reporting} of {network.communitiesTotal} communities reported a 24-hour count.
        </p>
      )}
    </div>
  );
}

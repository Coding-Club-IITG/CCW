"use client";

import { memo, useState } from "react";
import { ArrowUpRight, Crosshair } from "lucide-react";

import { siteName, stopNumber, type RingSite } from "@/lib/webring/ring";

import EmptyState from "@/components/shared/EmptyState";
import SearchInput from "@/components/shared/SearchInput";
import SiteStatus from "@/components/webring/SiteStatus";

import styles from "./RingDial.module.scss";

const Directory = memo(function Directory({
  sites,
  stops,
  onSelect,
}: {
  sites: RingSite[];
  stops: RingSite[];
  onSelect: (index: number) => void;
}) {
  const [query, setQuery] = useState("");
  const search = query.toLowerCase().trim();
  const numbers = new Map(stops.map((site, index) => [site.handle, index]));
  const rows = sites
    .map((site) => ({
      site,
      index: numbers.get(site.handle),
      name: siteName(site),
    }))
    .filter(({ site, name }) =>
      (name + " @" + site.handle).toLowerCase().includes(search),
    );
  return (
    <section className={styles.directory}>
      <header>
        <h2>Directory</h2>
        <SearchInput
          placeholder="Search by name or handle"
          value={query}
          onChange={setQuery}
        />
      </header>
      {!rows.length && <EmptyState title="No matching sites" />}
      <ol>
        {rows.map(({ site, index, name }) => (
          <li key={site.handle}>
            {index !== undefined && (
              <button
                type="button"
                title="Show on dial"
                aria-label={"Show " + name + " on dial"}
                onClick={() => onSelect(index)}
              >
                <Crosshair size={14} />
                {stopNumber(index)}
              </button>
            )}
            <a href={site.url} target="_blank" rel="noopener noreferrer">
              <strong>{name}</strong>
              <span>@{site.handle}</span>
              <SiteStatus status={site.status} />
              <ArrowUpRight size={18} aria-hidden="true" />
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
});
export default Directory;

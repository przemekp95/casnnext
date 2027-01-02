"use client";

import { useSyncExternalStore } from "react";

const year = new Intl.DateTimeFormat("pl-PL", {
  year: "numeric",
  timeZone: "Europe/Warsaw",
});

function subscribe(refresh: () => void) {
  const timer = window.setInterval(refresh, 60_000);
  window.addEventListener("pageshow", refresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("pageshow", refresh);
  };
}

export default function FooterCopyright({ renderedAt }: { renderedAt: number }) {
  // Hydrate cached HTML with its original year before reading the live clock.
  const currentYear = useSyncExternalStore(
    subscribe,
    () => year.format(Date.now()),
    () => year.format(renderedAt),
  );

  return <p className="mb-0">© {currentYear} CASN</p>;
}

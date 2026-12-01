/**
 * Switchable bugs for the QA demo. Each flag turns ONE realistic defect on.
 * Flags come from the BUGS env var (comma separated) and can be changed at runtime
 * through POST /api/bugs. The web app reads the active list at load time.
 * The testing system never reads this list: it tests the product as a black box.
 */
export const BUG_CATALOG: Record<string, string> = {
  'double-join': 'Join button stays enabled while joining; a quick double click adds the same person twice.',
  'stale-looks-live': 'Old telemetry and locations keep a "live" label forever.',
  'video-switch-mismatch': 'Switching drone changes the label but the video keeps playing the previous drone.',
  'video-frozen-live': 'A frozen video stream is still labelled "live".',
  'telemetry-wrong-drone': 'Drone 2 and drone 3 position updates are swapped on the server.',
  'marker-latlng-swap': 'Areas and lines drawn by others show up at swapped lat/lng (wrong place on the map).',
  'reconnect-duplicates': 'After a reconnect the client appends the snapshot to what it has, so messages and markers duplicate.',
  'ended-still-open': 'Ending the incident does not cut off live access; the link keeps working.',
  'audit-wrong-actor': 'Messages are attributed to the incident owner in the record, not to the sender.',
  'late-join-no-history': 'A late joiner gets participants but no earlier messages or markers.',
  'presence-never-offline': 'A participant who loses connection is still shown online to everyone.',
  'urgent-no-receipts': 'Receipts for urgent messages are dropped, so the sender never sees who got it.',
  'closed-accepts-writes': 'After the incident ends, connected clients can still add markers and messages and they are written into the record.',
  'weak-token': 'Join links are short and sequential instead of hard to guess.',
  'mobile-send-hidden': 'On a phone-sized screen the Send button is pushed off screen.',
};

const active = new Set<string>(
  (process.env.BUGS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s in BUG_CATALOG),
);

export const bugs = {
  has: (name: string): boolean => active.has(name),
  list: (): string[] => [...active],
  set: (names: string[]): string[] => {
    active.clear();
    for (const n of names) if (n in BUG_CATALOG) active.add(n);
    return [...active];
  },
};

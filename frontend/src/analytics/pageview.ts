export interface Pageview {
  eventId: string;
  visitorId: string;
  path: string;
  referrer: string;
}

interface TrackerOptions {
  production: boolean;
  hostname: string;
  doNotTrack: string | null;
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  uuid: () => string;
  referrer: string;
  send: (event: Pageview) => Promise<unknown>;
}

const PUBLIC_PATHS = new Set(['/destination', '/route-planner', '/flight-map', '/guide', '/account']);
const VISITOR_KEY = 'flight_analytics_visitor';
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** Track browser page entries, never query strings, account data or administrator pages. */
export function createPageviewTracker(options: TrackerOptions) {
  let lastPath = '';
  let visitorId: string | undefined;
  let entered = false;
  let pending = 0;
  const enabled = options.production && !['1', 'yes'].includes(options.doNotTrack || '')
    && !/^(localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(options.hostname);

  return (pathname: string): void => {
    if (!enabled) return;
    // React Router matches public routes case-insensitively and accepts trailing slashes.
    const normalized = pathname.toLowerCase().replace(/\/+$/, '');
    const path = pathname === '/' ? '/destination' : normalized;
    if (!PUBLIC_PATHS.has(path)) { lastPath = ''; return; }
    if (lastPath === path) return;
    lastPath = path;
    if (pending >= 4) return; // Fast rejection instead of an unbounded navigation queue.
    try {
      if (!visitorId) {
        try {
          const stored = options.storage.getItem(VISITOR_KEY);
          if (stored && UUID.test(stored)) visitorId = stored;
        } catch { /* Browser storage can be unavailable. Use a page-lifetime ID. */ }
        visitorId ||= options.uuid();
        try { options.storage.setItem(VISITOR_KEY, visitorId); } catch { /* Optional persistence. */ }
      }
      let referrer = '';
      if (!entered) {
        try {
          const source = new URL(options.referrer);
          if (['http:', 'https:'].includes(source.protocol) && source.hostname !== options.hostname) referrer = source.hostname;
        } catch { /* Missing or invalid source is direct traffic. */ }
      }
      entered = true;
      const event = { eventId: options.uuid(), visitorId, path, referrer };
      // At most four concurrent events and two bounded HTTP attempts per event.
      pending++;
      void (async () => {
        try {
          try { await options.send(event); }
          catch { await options.send(event); } // Keep the event ID across a retry.
        } catch { /* Failed analytics is disposable, not a navigation error. */ }
        finally { pending--; }
      })();
    } catch { /* Analytics must never interrupt navigation, including unavailable crypto. */ }
  };
}

import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { createPageviewTracker } from '@/analytics/pageview';
import { sendPageview } from '@/api/analytics';

// Lazy initialization keeps localStorage access inside a guarded function.
let track: ReturnType<typeof createPageviewTracker> | undefined;
function trackPage(path: string) {
  if (!track) {
    track = createPageviewTracker({
      production: import.meta.env.PROD,
      hostname: window.location.hostname,
      doNotTrack: navigator.doNotTrack,
      storage: {
        getItem: key => window.localStorage.getItem(key),
        setItem: (key, value) => window.localStorage.setItem(key, value),
      },
      uuid: () => window.crypto.randomUUID(),
      referrer: document.referrer,
      send: sendPageview,
    });
  }
  track(path);
}

export default function PageviewTracker() {
  const { pathname } = useLocation();
  useEffect(() => { trackPage(pathname); }, [pathname]);
  return null;
}

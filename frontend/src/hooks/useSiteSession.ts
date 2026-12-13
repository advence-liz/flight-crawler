import { useCallback, useEffect, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { getLoginOptions, getSiteAccount, SiteRequestError, type LoginOptions, type SiteAccount } from '@/api/site-auth';

type Session = { status: 'checking' | 'guest' | 'blocked' | 'unavailable' } | { status: 'member'; account: SiteAccount };

export function useSiteSession() {
  const [session, setSession] = useState<Session>({ status: 'checking' });
  const [options, setOptions] = useState<LoginOptions | null>();
  const inFlight = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);
  const invalidate = useCallback(() => {
    inFlight.current?.controller.abort();
    inFlight.current = null;
  }, []);
  const refresh = useCallback(() => {
    // Share only unfinished reads; every later refresh still revalidates the real session.
    if (inFlight.current) return inFlight.current.promise;
    const controller = new AbortController();
    const current = () => inFlight.current?.controller === controller && !controller.signal.aborted;
    setSession({ status: 'checking' });
    setOptions(undefined);
    const promise = Promise.all([
      getLoginOptions(controller.signal).then(value => {
        if (current()) setOptions(value?.github !== undefined ? value : null);
      }).catch(() => { if (current()) setOptions(null); }),
      getSiteAccount(controller.signal).then(account => {
        if (current()) setSession(account?.email ? { status: 'member', account } : { status: 'unavailable' });
      }).catch(error => {
        if (!current()) return;
        const code = error instanceof SiteRequestError ? error.status : undefined;
        setSession({ status: code === 401 ? 'guest' : code === 403 ? 'blocked' : 'unavailable' });
      }),
    ]).then(() => { if (current()) inFlight.current = null; });
    inFlight.current = { controller, promise };
    return promise;
  }, []);
  useEffect(() => {
    void refresh();
    return invalidate;
  }, [invalidate, refresh]);

  const setHasToken = (hasToken: boolean) => setSession(current => current.status === 'member'
    ? { ...current, account: { ...current.account, hasToken } } : current);
  const clearSession = () => {
    invalidate();
    setOptions(current => current === undefined ? null : current);
    setSession({ status: 'guest' });
  };
  return { session, options, refresh, setHasToken, clearSession };
}

export function useAccountPage() {
  return useOutletContext<{ accountSession: ReturnType<typeof useSiteSession>; tripAgentEnabled: boolean }>();
}

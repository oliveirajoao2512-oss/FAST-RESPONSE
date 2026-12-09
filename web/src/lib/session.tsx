import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, type ReactNode } from 'react';
import type { Role } from '@shared/constants';
import { can, type Actor } from '@shared/permissions';
import { get, post, setSlot, setUnauthorizedHandler, shouldAdoptLogin } from './api';
import { setTimezone } from './format';
import { stopPreview } from './preview';
import { disablePush, syncPush } from './push';

export interface Me extends Actor {
  name: string;
  email: string | null;
  role: Role;
  mustChangePassword: boolean;
  area: { id: number; name: string; slug: string } | null;
  /** Administrator previewing another profile (read-only). */
  preview?: boolean;
  /** PCP e Setup released to the plant manager and Produção (setting pcp.released) */
  pcpReleased?: boolean;
  /** released one by one in Configurações (pcp.users): PCP + view of Produção */
  pcpGranted?: boolean;
  /** released one by one in Configurações (pcp.launchers): launches production */
  prodLauncher?: boolean;
  /** released one by one in Configurações (pcp.indicators): Indicadores of OS, OA and production */
  indicatorsGranted?: boolean;
  /** Desempenho de setup released to Processos and the Plant Manager (setting pcp.setupDashboard) */
  setupDashReleased?: boolean;
  /** Fichas técnicas released to the process technicians (setting fichas.released) */
  fichasReleased?: boolean;
  /** warned of every saved ficha (setting fichas.notify): sees the fichas and marks them sent to the SGI */
  fichasNotify?: boolean;
}

interface SessionValue {
  me: Me | null;
  loading: boolean;
  unread: number;
  refresh: () => Promise<unknown>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionValue>(null!);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      // a new tab or window starts with the browser's latest login, in a copy of its own (see /api/auth/adopt)
      if (shouldAdoptLogin()) {
        try {
          setSlot((await post<{ slot: string }>('/api/auth/adopt')).slot);
        } catch {
          /* nobody logged in on this browser: the login screen */
        }
      }
      try {
        const r = await get('/api/auth/me');
        setTimezone(r.timezone);
        return r;
      } catch (e: any) {
        if (e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
  useEffect(() => {
    setUnauthorizedHandler(() => qc.setQueryData(['me'], null));
  }, [qc]);
  // a device that already allows notifications follows the person logged in
  const userId = q.data?.user?.id as string | undefined;
  const previewing = !!q.data?.user?.preview;
  useEffect(() => {
    if (userId && !previewing) void syncPush();
  }, [userId, previewing]);
  const value: SessionValue = {
    me: q.data?.user ?? null,
    loading: q.isLoading,
    unread: q.data?.unreadNotifications ?? 0,
    refresh: () => q.refetch(),
    // back to the login screen with nothing left in memory: a full reload, so no screen keeps the previous user's data
    logout: async () => {
      stopPreview(false);
      // this device stops receiving the notifications of whoever is leaving
      await disablePush().catch(() => {});
      await post('/api/auth/logout').catch(() => {});
      setSlot(null);
      try { sessionStorage.removeItem('fr-landed'); } catch { /* ignore */ }
      location.replace('/');
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useSession = () => useContext(Ctx);
export const useMe = () => useContext(Ctx).me!;
export { can };

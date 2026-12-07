import { useCallback, useEffect, useState } from 'react';
import { api, type Host, type ServiceInfo } from '../../lib/api';

const SERVICES_CHANGED_EVENT = 'hub:services-changed';

export function notifyServicesCatalogChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(SERVICES_CHANGED_EVENT));
  }
}

export function useServicesCatalog(hosts: Host[]) {
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [revision, setRevision] = useState(0);

  const refreshServices = useCallback(() => {
    setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleChange = () => setRevision((current) => current + 1);
    window.addEventListener(SERVICES_CHANGED_EVENT, handleChange);
    return () => window.removeEventListener(SERVICES_CHANGED_EVENT, handleChange);
  }, []);

  // Services are read-only preview descriptors. Keeping one shared list avoids
  // cloning the ServicesDialog state into the tab bar or inspector.
  useEffect(() => {
    if (hosts.length === 0) {
      setServices([]);
      return;
    }
    let active = true;
    void Promise.all(
      hosts.map(async (host) => {
        try {
          const result = await api.services(host.id);
          return result.services;
        } catch {
          return [];
        }
      }),
    ).then((lists) => {
      if (active) setServices(lists.flat());
    });
    return () => {
      active = false;
    };
  }, [hosts, revision]);

  return { services, setServices, refreshServices };
}

import { useEffect, useState } from 'react';
import { api, type Host, type ServiceInfo } from '../../lib/api';

export function useServicesCatalog(hosts: Host[]) {
  const [services, setServices] = useState<ServiceInfo[]>([]);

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
  }, [hosts]);

  return { services, setServices };
}

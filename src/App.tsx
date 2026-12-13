import { useEffect, useState } from 'react';
import { MemoryEvictionWorkspace } from './modules/memory-eviction/MemoryEvictionWorkspace';

const DEFAULT_ROUTE = 'vmscan';
const KNOWN_ROUTES = new Set(['vmscan']);

function normalizedBase(): string {
  const raw = import.meta.env.BASE_URL || '/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

function resolveRouteFromLocation(): string {
  const base = normalizedBase();
  let path = window.location.pathname;
  if (path.startsWith(base)) {
    path = path.slice(base.length);
  } else {
    path = path.replace(/^\/+/, '');
  }
  const slug = path.replace(/^\/+|\/+$/g, '').split('/')[0] ?? '';
  return KNOWN_ROUTES.has(slug) ? slug : DEFAULT_ROUTE;
}

export function App() {
  const [route, setRoute] = useState<string>(() => resolveRouteFromLocation());

  useEffect(() => {
    const base = normalizedBase();
    const expectedPath = `${base}${route}`;
    const currentNormalized = window.location.pathname.replace(/\/+$/, '');
    if (currentNormalized !== expectedPath.replace(/\/+$/, '')) {
      window.history.replaceState(null, '', expectedPath + window.location.search + window.location.hash);
    }

    const onPopState = () => setRoute(resolveRouteFromLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [route]);

  switch (route) {
    case 'vmscan':
    default:
      return <MemoryEvictionWorkspace />;
  }
}

export default App;

export function withBase(path: string): string {
  if (/^https?:\/\//.test(path) || path.startsWith('#')) {
    return path;
  }
  const base = import.meta.env.BASE_URL.endsWith('/')
    ? import.meta.env.BASE_URL
    : `${import.meta.env.BASE_URL}/`;
  const cleanPath = path.replace(/^\/+/, '');
  return `${base}${cleanPath}`;
}

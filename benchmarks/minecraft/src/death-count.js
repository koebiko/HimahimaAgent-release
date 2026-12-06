export function countDeaths(events) {
  return (events ?? []).filter(event => event?.type === 'death').length;
}
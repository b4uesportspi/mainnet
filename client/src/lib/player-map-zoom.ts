export const DETAILED_MAP_ALTITUDE_THRESHOLD = 0.22;
export const GLOBE_RETURN_MAP_ZOOM_THRESHOLD = 8.5;

export function shouldOpenDetailedMap(altitude: number): boolean {
  return Number.isFinite(altitude) && altitude <= DETAILED_MAP_ALTITUDE_THRESHOLD;
}

export function shouldReturnToGlobe(zoom: number): boolean {
  return Number.isFinite(zoom) && zoom <= GLOBE_RETURN_MAP_ZOOM_THRESHOLD;
}

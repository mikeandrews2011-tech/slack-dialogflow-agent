const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
export const MAPS_DEFAULT_ORIGIN = 'Minneapolis, MN';
export const MAPS_SETUP_REPLY =
  'Maps is not set up yet. Ask Mike to add a Google Maps API key as GOOGLE_MAPS_API_KEY in the bot settings.';

const KNOWN_PLACES = new Map([
  ['airport', 'Minneapolis–Saint Paul International Airport, MN'],
  ['the airport', 'Minneapolis–Saint Paul International Airport, MN'],
  ['msp', 'Minneapolis–Saint Paul International Airport, MN'],
  ['msp airport', 'Minneapolis–Saint Paul International Airport, MN'],
  ['minneapolis airport', 'Minneapolis–Saint Paul International Airport, MN'],
  ['minneapolis st paul airport', 'Minneapolis–Saint Paul International Airport, MN'],
  ['mall of america', 'Mall of America, Bloomington, MN'],
  ['moa', 'Mall of America, Bloomington, MN'],
  ['target field', 'Target Field, Minneapolis, MN'],
  ['us bank stadium', 'U.S. Bank Stadium, Minneapolis, MN'],
  ['u.s. bank stadium', 'U.S. Bank Stadium, Minneapolis, MN'],
  ['downtown', 'Downtown Minneapolis, MN'],
  ['downtown minneapolis', 'Downtown Minneapolis, MN'],
  ['minneapolis downtown', 'Downtown Minneapolis, MN'],
  ['state fair', 'Minnesota State Fairgrounds, Falcon Heights, MN'],
  ['minnesota state fair', 'Minnesota State Fairgrounds, Falcon Heights, MN'],
  ['como park', 'Como Park, Saint Paul, MN'],
  ['como zoo', 'Como Park Zoo and Conservatory, Saint Paul, MN'],
  ['mystic lake', 'Mystic Lake Casino Hotel, Prior Lake, MN'],
  ['edina', 'Edina, MN'],
  ['bloomington', 'Bloomington, MN'],
  ['brooklyn park', 'Brooklyn Park, MN'],
  ['plymouth', 'Plymouth, MN'],
  ['woodbury', 'Woodbury, MN'],
]);

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeMapsPlace(input, { defaultOrigin = MAPS_DEFAULT_ORIGIN } = {}) {
  const raw = cleanText(input);
  if (!raw) {
    return '';
  }
  const lower = raw
    .toLowerCase()
    .replace(/[?.!]+$/g, '')
    .replace(/^the\s+/, 'the ')
    .replace(/\s+/g, ' ')
    .trim();
  if (['here', 'my home', 'home', 'my location', 'my house'].includes(lower)) {
    return defaultOrigin;
  }
  const withoutThe = lower.replace(/^the\s+/, '');
  if (KNOWN_PLACES.has(lower)) {
    return KNOWN_PLACES.get(lower);
  }
  if (KNOWN_PLACES.has(withoutThe)) {
    return KNOWN_PLACES.get(withoutThe);
  }
  if (/\bairport\b/.test(lower) && !/,/.test(lower)) {
    return 'Minneapolis–Saint Paul International Airport, MN';
  }
  return raw;
}

function parseDurationSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const match = String(value ?? '').match(/^(\d+(?:\.\d+)?)s$/i);
  return match ? Number(match[1]) : NaN;
}

function modeLabel(mode) {
  switch (String(mode ?? '').toUpperCase()) {
    case 'WALK':
      return 'walking';
    case 'BICYCLE':
      return 'by bike';
    case 'TRANSIT':
      return 'by transit';
    default:
      return 'by car';
  }
}

function userError(message, userMessage, status) {
  const error = new Error(message);
  error.userMessage = userMessage;
  if (status !== undefined) {
    error.status = status;
  }
  return error;
}

export function createMapsService({
  apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.MAPS_API_KEY,
  fetchImpl = fetch,
  timeoutMs = 8000,
  defaultOrigin = MAPS_DEFAULT_ORIGIN,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const configured = Boolean(key);

  async function lookupDirections({ origin, destination, mode = 'DRIVE' } = {}) {
    if (!configured) {
      throw userError('Maps API key is missing.', MAPS_SETUP_REPLY);
    }
    const dest = normalizeMapsPlace(destination, { defaultOrigin });
    if (!dest) {
      throw userError('Destination missing.', 'Tell me where you want to go.');
    }
    const from = normalizeMapsPlace(origin, { defaultOrigin }) || defaultOrigin;
    const travelMode = ['DRIVE', 'WALK', 'BICYCLE', 'TRANSIT'].includes(
      String(mode ?? '').toUpperCase(),
    )
      ? String(mode).toUpperCase()
      : 'DRIVE';
    const body = {
      origin: { address: from },
      destination: { address: dest },
      travelMode,
      units: 'IMPERIAL',
      languageCode: 'en-US',
      ...(travelMode === 'DRIVE' ? { routingPreference: 'TRAFFIC_AWARE' } : {}),
    };

    let response;
    try {
      response = await fetchImpl(ROUTES_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask':
            'routes.distanceMeters,routes.duration,routes.localizedValues',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw userError(
        `Maps network error: ${error?.message ?? error}`,
        'Maps could not be reached right now. Please try again.',
      );
    }
    if (!response.ok) {
      throw userError(
        `Maps API returned HTTP ${response.status}.`,
        'Maps could not answer. Check that the Maps API key is valid and the Routes API is allowed.',
        response.status,
      );
    }
    const data = await response.json().catch(() => null);
    const route = Array.isArray(data?.routes) ? data.routes[0] : null;
    if (!route) {
      throw userError(
        'Maps returned no route.',
        `I could not find a route from ${from} to ${dest}.`,
      );
    }
    const meters = Number(route.distanceMeters);
    const seconds = parseDurationSeconds(route.duration);
    const localized = cleanText(route.localizedValues?.duration?.text);
    const distanceMiles = Number.isFinite(meters)
      ? Math.round((meters / 1609.344) * 10) / 10
      : null;
    let durationText = localized;
    if (!durationText && Number.isFinite(seconds)) {
      const minutes = Math.max(1, Math.round(seconds / 60));
      durationText = `${minutes} min`;
    }
    if (distanceMiles === null || !durationText) {
      throw userError('Maps returned incomplete route data.', 'Maps could not answer right now.');
    }
    return {
      origin: from,
      destination: dest,
      distanceMiles,
      durationText,
      mode: travelMode,
    };
  }

  return { configured, lookupDirections, defaultOrigin };
}

export function formatDirectionsReply(route) {
  const label = modeLabel(route.mode);
  return `From ${route.origin} to ${route.destination} is ${route.distanceMiles} miles and about ${route.durationText} ${label}.`;
}

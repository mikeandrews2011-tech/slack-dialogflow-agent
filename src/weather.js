export const GEOCODING_API_URL =
  'https://geocoding-api.open-meteo.com/v1/search';
export const FORECAST_API_URL = 'https://api.open-meteo.com/v1/forecast';
export const PHONE_WEATHER_TIMEOUT_MS = 2500;
export const DEFAULT_WEATHER_CITY = 'Minneapolis';

export const PHONE_WEATHER_FAILED_REPLY =
  'Sorry, I could not get the weather right now. Please try again in a moment.';

/**
 * Map a WMO weather code from Open-Meteo to a short plain phrase.
 */
export function weatherCodeToPhrase(code) {
  const value = Number(code);
  if (!Number.isFinite(value)) {
    return '';
  }
  if (value === 0) {
    return 'clear';
  }
  if (value === 1 || value === 2) {
    return 'partly cloudy';
  }
  if (value === 3) {
    return 'cloudy';
  }
  if (value === 45 || value === 48) {
    return 'fog';
  }
  if (value >= 51 && value <= 57) {
    return 'drizzle';
  }
  if (
    (value >= 61 && value <= 67) ||
    (value >= 80 && value <= 82)
  ) {
    return 'rain';
  }
  if (
    (value >= 71 && value <= 77) ||
    value === 85 ||
    value === 86
  ) {
    return 'snow';
  }
  if (value >= 95 && value <= 99) {
    return 'thunderstorm';
  }
  return '';
}

export function formatWeatherReply({ temperature, phrase, place, stale } = {}) {
  const temp = Math.round(Number(temperature));
  if (!Number.isFinite(temp)) {
    return PHONE_WEATHER_FAILED_REPLY;
  }
  const city =
    String(place ?? '')
      .replace(/\s+/g, ' ')
      .trim() || DEFAULT_WEATHER_CITY;
  const condition = String(phrase ?? '').trim();
  if (stale) {
    return condition
      ? `As of my last check, it is ${temp} degrees and ${condition} in ${city}.`
      : `As of my last check, it is ${temp} degrees in ${city}.`;
  }
  return condition
    ? `It is ${temp} degrees and ${condition} in ${city} right now.`
    : `It is ${temp} degrees in ${city} right now.`;
}

async function getJson(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch {
      // The body is not needed.
    }
    throw new Error(`Weather API returned HTTP ${response.status}.`);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object') {
    throw new Error('Weather API returned no data.');
  }
  return data;
}

/**
 * Free, keyless current weather from Open-Meteo. The city is geocoded first,
 * then the forecast is fetched. Both requests share one short time budget.
 */
export async function lookupPhoneWeather(
  city = DEFAULT_WEATHER_CITY,
  { fetchImpl = fetch, timeoutMs = PHONE_WEATHER_TIMEOUT_MS } = {},
) {
  const query = String(city ?? '').trim() || DEFAULT_WEATHER_CITY;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  const geocodeUrl = new URL(GEOCODING_API_URL);
  geocodeUrl.searchParams.set('name', query);
  geocodeUrl.searchParams.set('count', '1');
  geocodeUrl.searchParams.set('language', 'en');
  geocodeUrl.searchParams.set('format', 'json');

  const geo = await getJson(geocodeUrl.toString(), fetchImpl, remainingMs());
  const match = Array.isArray(geo.results) ? geo.results[0] : null;
  const latitude = Number(match?.latitude);
  const longitude = Number(match?.longitude);
  if (!match || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error(`No weather location found for ${query}.`);
  }
  const place =
    String(match.name ?? '')
      .replace(/\s+/g, ' ')
      .trim() || query;

  const forecastUrl = new URL(FORECAST_API_URL);
  forecastUrl.searchParams.set('latitude', String(latitude));
  forecastUrl.searchParams.set('longitude', String(longitude));
  forecastUrl.searchParams.set(
    'current',
    'temperature_2m,apparent_temperature,precipitation,weather_code',
  );
  forecastUrl.searchParams.set('temperature_unit', 'fahrenheit');
  forecastUrl.searchParams.set('timezone', 'auto');

  const forecast = await getJson(
    forecastUrl.toString(),
    fetchImpl,
    remainingMs(),
  );
  const current = forecast.current ?? {};
  const temperature = Number(current.temperature_2m);
  if (!Number.isFinite(temperature)) {
    throw new Error('Weather API returned no temperature.');
  }

  return {
    temperature,
    phrase: weatherCodeToPhrase(current.weather_code),
    place,
  };
}

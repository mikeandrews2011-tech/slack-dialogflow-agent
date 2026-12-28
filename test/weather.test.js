import assert from 'node:assert/strict';
import test from 'node:test';

import { parseWeatherQuestion } from '../src/phone.js';
import {
  DEFAULT_WEATHER_CITY,
  FORECAST_API_URL,
  formatWeatherReply,
  FORECAST_FALLBACK_API_URLS,
  GEOCODING_API_URL,
  lookupPhoneWeather,
  PHONE_WEATHER_FAILED_REPLY,
  PHONE_WEATHER_TIMEOUT_MS,
  weatherCodeToPhrase,
  WTTR_API_URL,
} from '../src/weather.js';

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('weatherCodeToPhrase maps WMO codes to short plain phrases', () => {
  assert.equal(weatherCodeToPhrase(0), 'clear');
  assert.equal(weatherCodeToPhrase(1), 'partly cloudy');
  assert.equal(weatherCodeToPhrase(2), 'partly cloudy');
  assert.equal(weatherCodeToPhrase(3), 'cloudy');
  assert.equal(weatherCodeToPhrase(45), 'fog');
  assert.equal(weatherCodeToPhrase(48), 'fog');
  assert.equal(weatherCodeToPhrase(53), 'drizzle');
  assert.equal(weatherCodeToPhrase(63), 'rain');
  assert.equal(weatherCodeToPhrase(81), 'rain');
  assert.equal(weatherCodeToPhrase(73), 'snow');
  assert.equal(weatherCodeToPhrase(95), 'thunderstorm');
  assert.equal(weatherCodeToPhrase(undefined), '');
  assert.equal(weatherCodeToPhrase(1234), '');
});

test('formatWeatherReply gives one short sentence with no links', () => {
  assert.equal(
    formatWeatherReply({
      temperature: 34.4,
      phrase: 'cloudy',
      place: 'Minneapolis',
    }),
    'It is 34 degrees and cloudy in Minneapolis right now.',
  );
  assert.equal(
    formatWeatherReply({ temperature: 71, phrase: '', place: 'Austin' }),
    'It is 71 degrees in Austin right now.',
  );
  assert.equal(
    formatWeatherReply({
      temperature: 34.4,
      phrase: 'cloudy',
      place: 'Minneapolis',
      stale: true,
    }),
    'As of my last check, it is 34 degrees and cloudy in Minneapolis.',
  );
  assert.equal(
    formatWeatherReply({ temperature: 71, phrase: '', place: 'Austin', stale: true }),
    'As of my last check, it is 71 degrees in Austin.',
  );
  assert.equal(
    formatWeatherReply({ temperature: 'nope', phrase: 'clear', place: 'Minneapolis' }),
    PHONE_WEATHER_FAILED_REPLY,
  );
});

test('parseWeatherQuestion matches phone phrases and extracts the city', () => {
  const cases = [
    ['weather', DEFAULT_WEATHER_CITY],
    ['weather today', DEFAULT_WEATHER_CITY],
    ["What's the weather?", DEFAULT_WEATHER_CITY],
    ['What is the weather', DEFAULT_WEATHER_CITY],
    ['How is the weather in New York?', 'new york'],
    ['weather in Chicago', 'chicago'],
    ['weather in Minneapolis', 'minneapolis'],
    ['Is it snowing in Denver?', 'denver'],
    ['is it raining in Seattle', 'seattle'],
    ['Can you tell me the weather?', DEFAULT_WEATHER_CITY],
    ['is it snowing', DEFAULT_WEATHER_CITY],
    ['weather in Chicago right now', 'chicago'],
    ['yes i need to know the curretn temp', DEFAULT_WEATHER_CITY],
    ['what is the temperature?', DEFAULT_WEATHER_CITY],
    ['how hot is it', DEFAULT_WEATHER_CITY],
    ['how cold is it right now', DEFAULT_WEATHER_CITY],
    ['how hot is it in Austin', 'austin'],
    ['what is the temperature in New York?', 'new york'],
    ['how cold is it in Denver right now', 'denver'],
  ];
  for (const [text, city] of cases) {
    assert.deepEqual(parseWeatherQuestion(text), { matched: true, city }, text);
  }
  assert.deepEqual(parseWeatherQuestion('what is the capital of France?'), {
    matched: false,
    city: '',
  });
  assert.deepEqual(parseWeatherQuestion('play music'), {
    matched: false,
    city: '',
  });
});

test('lookupPhoneWeather geocodes a city and reads the current forecast', async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (url.startsWith(GEOCODING_API_URL)) {
      return jsonResponse({
        results: [
          { name: 'Chicago', latitude: 41.85, longitude: -87.65 },
        ],
      });
    }
    if (url.startsWith(FORECAST_API_URL)) {
      return jsonResponse({
        current: {
          temperature_2m: 34.2,
          apparent_temperature: 28,
          precipitation: 0,
          weather_code: 3,
        },
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const result = await lookupPhoneWeather('Chicago', { fetchImpl });
  assert.deepEqual(result, {
    temperature: 34.2,
    phrase: 'cloudy',
    place: 'Chicago',
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].init.signal instanceof AbortSignal, true);

  const geoUrl = new URL(requests[0].url);
  assert.equal(geoUrl.searchParams.get('name'), 'Chicago');
  assert.equal(geoUrl.searchParams.get('count'), '1');
  assert.equal(geoUrl.searchParams.get('language'), 'en');
  assert.equal(geoUrl.searchParams.get('format'), 'json');

  const forecastUrl = new URL(requests[1].url);
  assert.equal(forecastUrl.searchParams.get('latitude'), '41.85');
  assert.equal(forecastUrl.searchParams.get('longitude'), '-87.65');
  assert.equal(
    forecastUrl.searchParams.get('current'),
    'temperature_2m,apparent_temperature,precipitation,weather_code',
  );
  assert.equal(forecastUrl.searchParams.get('temperature_unit'), 'fahrenheit');
  assert.equal(forecastUrl.searchParams.get('timezone'), 'auto');
});

test('lookupPhoneWeather uses an alternate Open-Meteo host when the main host fails', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith(FORECAST_API_URL)) {
      return jsonResponse({ error: true, reason: 'rate limited' }, 429);
    }
    if (url.startsWith(FORECAST_FALLBACK_API_URLS[0])) {
      return jsonResponse({
        current: { temperature_2m: 31.2, weather_code: 1 },
      });
    }
    throw new Error(`Unexpected URL ${url}`);
  };
  const result = await lookupPhoneWeather('Minneapolis', { fetchImpl });
  assert.deepEqual(result, {
    temperature: 31.2,
    phrase: 'partly cloudy',
    place: 'Minneapolis',
  });
  assert.equal(urls.length, 2);
  assert.ok(urls[0].startsWith(FORECAST_API_URL));
  assert.ok(urls[1].startsWith(FORECAST_FALLBACK_API_URLS[0]));
});

test('lookupPhoneWeather uses a real wttr.in value when every Open-Meteo host fails', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith(WTTR_API_URL)) {
      return jsonResponse({
        current_condition: [
          { temp_F: '23', weatherDesc: [{ value: 'Cloudy' }] },
        ],
        nearest_area: [{ areaName: [{ value: 'Minneapolis' }] }],
      });
    }
    return jsonResponse({ error: true, reason: 'rate limited' }, 429);
  };
  const startedAt = Date.now();
  const result = await lookupPhoneWeather('Minneapolis', { fetchImpl });
  assert.deepEqual(result, {
    temperature: 23,
    phrase: 'cloudy',
    place: 'Minneapolis',
  });
  assert.ok(Date.now() - startedAt < 1000);
  assert.equal(urls.length, 4);
  assert.ok(urls[3].startsWith(`${WTTR_API_URL}/Minneapolis?`));
  assert.equal(new URL(urls[3]).searchParams.get('format'), 'j1');
});

test('lookupPhoneWeather defaults to Minneapolis with no city and fails cleanly', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith(GEOCODING_API_URL)) {
      return jsonResponse({
        results: [{ name: 'Minneapolis', latitude: 44.98, longitude: -93.26 }],
      });
    }
    return jsonResponse({
      current: { temperature_2m: 40, weather_code: 0 },
    });
  };
  const result = await lookupPhoneWeather('', { fetchImpl });
  assert.equal(result.phrase, 'clear');
  assert.equal(result.place, 'Minneapolis');
  const firstUrl = new URL(urls[0]);
  assert.equal(firstUrl.origin + firstUrl.pathname, FORECAST_API_URL);
  assert.equal(firstUrl.searchParams.get('latitude'), '44.9778');
  assert.equal(firstUrl.searchParams.get('longitude'), '-93.265');
  assert.equal(
    urls.some((url) => url.startsWith(GEOCODING_API_URL)),
    false,
    'a known city skips geocoding',
  );

  await assert.rejects(
    lookupPhoneWeather('Nowhere', {
      fetchImpl: async () => jsonResponse({ results: [] }),
    }),
    /No weather location found/,
  );

  await assert.rejects(
    lookupPhoneWeather('Minneapolis', {
      fetchImpl: async () => jsonResponse({ error: true }, 500),
    }),
    /Weather API returned HTTP 500/,
  );

  await assert.rejects(
    lookupPhoneWeather('Minneapolis', {
      fetchImpl: async (url) =>
        url.startsWith(GEOCODING_API_URL)
          ? jsonResponse({
              results: [{ name: 'Minneapolis', latitude: 44.98, longitude: -93.26 }],
            })
          : jsonResponse({ current: {} }),
    }),
    /Weather API returned no temperature/,
  );

  assert.equal(PHONE_WEATHER_TIMEOUT_MS, 2500);
});

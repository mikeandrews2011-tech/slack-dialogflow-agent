import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDeezerUrl,
  extractSongs,
  formatSongFallback,
  formatSongResults,
  freeMusicArchiveUrl,
  isSongRequest,
  normalizeSongQuery,
  searchSongs,
  SongError,
} from '../src/songs.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('isSongRequest matches song asks and leaves station requests alone', () => {
  const songs = [
    'i need a link to a song',
    'link to a song',
    'play song by queen',
    'play songs',
    'find me a song',
    'songs by the beatles',
    'recommend a song',
  ];
  for (const text of songs) {
    assert.equal(isSongRequest(text), true, text);
  }
  const stations = [
    'play iheart edm',
    'play 90s',
    'play z100 chicago',
    'play music',
    'iheart z100',
    'make me a song',
    'what is song of the year?',
  ];
  for (const text of stations) {
    assert.equal(isSongRequest(text), false, text);
  }
});

test('normalizeSongQuery strips request words and keeps the title or artist', () => {
  assert.equal(normalizeSongQuery('i need a link to a song'), '');
  assert.equal(normalizeSongQuery('link to a song'), '');
  assert.equal(normalizeSongQuery('play song by Queen'), 'Queen');
  assert.equal(normalizeSongQuery('play a song by Queen'), 'Queen');
  assert.equal(normalizeSongQuery('find me a song happy'), 'happy');
  assert.equal(normalizeSongQuery('play songs please'), '');
  assert.equal(normalizeSongQuery('   '), '');
});

test('buildDeezerUrl uses search for a title and the chart for a general song', () => {
  const search = new URL(buildDeezerUrl('happy', 5));
  assert.equal(search.origin + search.pathname, 'https://api.deezer.com/search');
  assert.equal(search.searchParams.get('q'), 'happy');
  assert.equal(search.searchParams.get('limit'), '5');

  const chart = new URL(buildDeezerUrl('i need a link to a song', 5));
  assert.equal(
    chart.origin + chart.pathname,
    'https://api.deezer.com/chart/0/tracks',
  );
  assert.equal(chart.searchParams.get('q'), null);
});

test('extractSongs keeps valid Deezer track links and free previews', () => {
  const songs = extractSongs(
    {
      data: [
        {
          title: 'Happy',
          artist: { name: 'Pharrell Williams' },
          link: 'https://www.deezer.com/track/123',
          preview: 'https://cdnt-preview.dzcdn.net/api/1/abc.mp3',
        },
        { title: 'Bad link', artist: { name: 'X' }, link: 'https://example.com/x' },
        { artist: { name: 'X' }, link: 'https://www.deezer.com/track/456' },
        { title: ' ', link: 'https://www.deezer.com/track/789' },
        {
          title: 'Happy again',
          artist: { name: 'Pharrell Williams' },
          link: 'https://www.deezer.com/track/123',
        },
        {
          title: 'Shape of You',
          artist: { name: 'Ed Sheeran' },
          link: 'https://www.deezer.com/track/321',
        },
      ],
    },
    5,
  );
  assert.deepEqual(songs, [
    {
      title: 'Happy',
      artist: 'Pharrell Williams',
      url: 'https://www.deezer.com/track/123',
      previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/abc.mp3',
    },
    {
      title: 'Shape of You',
      artist: 'Ed Sheeran',
      url: 'https://www.deezer.com/track/321',
      previewUrl: '',
    },
  ]);
});

test('searchSongs calls Deezer, maps songs, and rejects on errors', async () => {
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    return jsonResponse({
      data: [
        {
          title: 'Bohemian Rhapsody',
          artist: { name: 'Queen' },
          link: 'https://www.deezer.com/track/999',
          preview: 'https://cdnt-preview.dzcdn.net/api/1/xyz.mp3',
        },
      ],
    });
  };

  const songs = await searchSongs('play song by Queen', { fetchImpl });
  assert.equal(songs.length, 1);
  assert.equal(songs[0].title, 'Bohemian Rhapsody');
  assert.equal(songs[0].artist, 'Queen');
  assert.equal(songs[0].url, 'https://www.deezer.com/track/999');
  assert.equal(songs[0].previewUrl, 'https://cdnt-preview.dzcdn.net/api/1/xyz.mp3');
  const requested = new URL(requests[0]);
  assert.equal(requested.searchParams.get('q'), 'Queen');

  const generic = await searchSongs('i need a link to a song', { fetchImpl });
  assert.equal(generic.length, 1);
  const chart = new URL(requests[1]);
  assert.equal(chart.pathname, '/chart/0/tracks');

  await assert.rejects(
    searchSongs('happy', {
      fetchImpl: async () => new Response('busy', { status: 503 }),
    }),
    SongError,
  );
  await assert.rejects(
    searchSongs('happy', {
      fetchImpl: async () => new Response('not json', { status: 200 }),
    }),
    SongError,
  );
});

test('formatSongResults uses Slack links for each song and its free preview', () => {
  const reply = formatSongResults([
    {
      title: 'Happy',
      artist: 'Pharrell Williams',
      url: 'https://www.deezer.com/track/123',
      previewUrl: 'https://cdnt-preview.dzcdn.net/api/1/abc.mp3',
    },
    {
      title: 'Shape of You',
      artist: 'Ed Sheeran',
      url: 'https://www.deezer.com/track/321',
      previewUrl: '',
    },
  ]);
  assert.equal(
    reply,
    [
      'Song matches:',
      '1. <https://www.deezer.com/track/123|Happy> — Pharrell Williams · <https://cdnt-preview.dzcdn.net/api/1/abc.mp3|free 30-second preview>',
      '2. <https://www.deezer.com/track/321|Shape of You> — Ed Sheeran',
    ].join('\n'),
  );
  assert.equal(formatSongResults([]), '');
});

test('formatSongFallback gives a Free Music Archive link with the query', () => {
  assert.equal(
    freeMusicArchiveUrl('play song by Queen'),
    'https://freemusicarchive.org/search?quicksearch=Queen',
  );
  const reply = formatSongFallback('play song by Queen');
  assert.match(
    reply,
    /^No song matches right now\. Free music archive: <https:\/\/freemusicarchive\.org\/search\?quicksearch=Queen\|Free Music Archive: Queen>$/,
  );
  const generic = formatSongFallback('i need a link to a song');
  assert.match(
    generic,
    /<https:\/\/freemusicarchive\.org\/search\|Free Music Archive songs>$/,
  );
});

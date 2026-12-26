/** Helpers for short Gmail sender names, addresses, and muted-sender checks. */

export function headerValue(headers, name) {
  const target = String(name ?? '').toLowerCase();
  const item = (Array.isArray(headers) ? headers : []).find(
    (header) => String(header?.name ?? '').toLowerCase() === target,
  );
  return typeof item?.value === 'string' ? item.value.trim() : '';
}

export function senderDisplay(from) {
  const raw = String(from ?? '').trim();
  if (!raw) {
    return 'Unknown sender';
  }
  const match = raw.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/);
  const name = match?.[1]?.trim();
  return name || raw.replace(/^<|>$/g, '') || 'Unknown sender';
}

export function senderEmail(from) {
  const raw = String(from ?? '').trim();
  const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) {
    return angle[1].trim().toLowerCase();
  }
  const bare = raw.match(/[^\s<>"]+@[^\s<>"]+/);
  return bare?.[0]?.trim().toLowerCase() ?? '';
}

/** Store an email address when possible, otherwise the sender words. */
export function normalizeMuteEntry(sender) {
  const raw = String(sender ?? '').trim();
  if (!raw) {
    return '';
  }
  return senderEmail(raw) || senderDisplay(raw).toLowerCase();
}

export function isMutedSender(from, mutedSenders = []) {
  const raw = String(from ?? '').toLowerCase();
  const email = senderEmail(from);
  const display = senderDisplay(from).toLowerCase();
  return (Array.isArray(mutedSenders) ? mutedSenders : []).some((entry) => {
    const value = String(entry ?? '').trim().toLowerCase();
    if (!value) {
      return false;
    }
    if (email && value === email) {
      return true;
    }
    if (display && value === display) {
      return true;
    }
    return raw.includes(value);
  });
}

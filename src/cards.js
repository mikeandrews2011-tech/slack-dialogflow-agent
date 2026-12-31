function escapeMrkdwn(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Slack card for a call, text, or Messenger action. It shows the contact
 * name and saved Google Contact photo with the action and the result. When
 * no photo is saved it says so plainly under the card.
 */
export const INFORMATION_UNAVAILABLE_NAME = 'Information unavailable';

export function isInformationUnavailableContact(contact) {
  return (
    contact?.informationUnavailable === true ||
    String(contact?.name ?? '').trim() === INFORMATION_UNAVAILABLE_NAME
  );
}

export function contactActionBlocks({ contact, action = '', result = '' } = {}) {
  const unavailable = isInformationUnavailableContact(contact);
  const name = unavailable
    ? INFORMATION_UNAVAILABLE_NAME
    : String(contact?.name ?? 'Contact').trim() || 'Contact';
  const photoUrl = String(contact?.photoUrl ?? '').trim();
  const hasPhoto = !unavailable && /^https:\/\//i.test(photoUrl);
  const lines = [
    `*${escapeMrkdwn(name)}*`,
    `Action: ${escapeMrkdwn(action)}`,
    `Result: ${escapeMrkdwn(result)}`,
  ];
  const section = {
    type: 'section',
    text: { type: 'mrkdwn', text: lines.join('\n') },
  };
  if (hasPhoto) {
    section.accessory = {
      type: 'image',
      image_url: photoUrl,
      alt_text: `Photo of ${name}`,
    };
  }
  const blocks = [section];
  if (unavailable) {
    return blocks;
  }
  if (!hasPhoto) {
    blocks.push({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: 'No photo saved in Google Contacts.',
        },
      ],
    });
  }
  return blocks;
}

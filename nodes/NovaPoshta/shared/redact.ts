const MAX_LENGTH = 400;
/** The patterns below get slow on very long texts. */
const MAX_READ = 2000;

const PATTERNS: Array<[RegExp, string]> = [
	// "apiKey": "…", apiKey=…, /apiKey/…
	[/(api[\s_-]?key["']?\s*[:=/]+\s*["']?)[^\s"'&/,}]+/gi, '$1[hidden]'],
	// Keys issued by Nova Poshta are 32 hexadecimal characters.
	[/\b[0-9a-f]{32}\b/gi, '[hidden]'],
	[/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]'],
	[/(?<![\d-])\+?(?:38)?0\d{9}(?!\d)/g, '[phone]'],
];

/**
 * Prepares text that came from outside for an error message or the log: the key, phone numbers
 * and email addresses are taken out, markup is dropped, the length is limited.
 */
export function redact(value: string, secret = ''): string {
	let text = value;
	if (secret) {
		text = text.split(secret).join('[hidden]').split(encodeURIComponent(secret)).join('[hidden]');
	}
	text = text.slice(0, MAX_READ);
	for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
	text = text
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
}

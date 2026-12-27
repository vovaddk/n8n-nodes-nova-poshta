/** What to do about an answer of Nova Poshta, by its code or by the words in it. */
const BY_CODE: Record<string, string> = {
	'20000200068':
		'Check the API key in the credential. Keys expire and can be replaced in the business cabinet.',
	'20000200069': 'The API key in the credential is empty.',
	'20000200102': 'Choose the recipient city from the list again.',
	'20000200103': 'Choose the recipient city from the list again.',
	'20000200104': 'Choose the recipient city from the list again.',
	'20000200105': 'Choose the sender city from the list again.',
	'20000200106': 'Choose the sender city from the list again.',
	'20000200107': 'Choose the sender city from the list again.',
	'20000200118': 'Set the declared value as a number in hryvnias.',
	'20000200119': 'Lower the declared value: it is above the limit for this shipment.',
	'20000200150': 'Fill in the description of the contents.',
	'20000200151': 'Shorten the description of the contents.',
	'20000200152': 'Fill in the description of the contents with ordinary letters.',
	'20000200153': 'The waybill is in a registry. Remove it from the registry first.',
	'20000200154': 'The label is already printed, so the waybill can no longer be changed.',
	'20000200188': 'The order reference has characters that Nova Poshta does not accept.',
	'20000200189': 'Shorten the order reference.',
	'20000300415': 'There is no such waybill in this account. Check the number and the credential.',
	'20000300416': 'The waybill belongs to another account. Check the credential.',
	'20000400455': 'The ship date is in the past. Set today or a later date.',
	'20000400456': 'Set the ship date as a date, for example 2027-01-31.',
	'20000203297': 'The declared value is above the limit for parcel lockers. Choose a branch.',
	'20000204015': 'The declared value is above the limit for parcel lockers. Choose a branch.',
	'20000203941': 'The parcel is already in the locker, so the waybill can no longer be changed.',
	'20000204044': 'The waybill is already deleted.',
	'20002102170': 'The waybill is already deleted.',
	'20000301006': 'The waybill already has these values, there is nothing to change.',
	'20000202403': 'The declared value is above the limit of the chosen branch.',
	'20000203726': 'The declared value is above the limit of the chosen branch.',
	'20000203727': 'The declared value is above the limit of the chosen branch.',
	'20000100527': 'Fill in the first name of the recipient in Ukrainian letters.',
	'20001401442': 'A waybill number has 14 digits. Check the number.',
	'20001300961': 'There is no such registry. It may have been deleted.',
	'20000100016': 'Nova Poshta is not available right now. Run the node again later.',
};

const BY_WORDS: Array<[RegExp, string]> = [
	[/api\s?key/i, BY_CODE['20000200068']],
	[/phone/i, 'Check the phone number: it must be a Ukrainian mobile number such as 0671234567.'],
	[
		/(first|last|middle)\s?name/i,
		'Check the name: Nova Poshta accepts names in Ukrainian letters only.',
	],
	[/afterpayment|backwarddelivery|redelivery/i, 'Check the cash on delivery amount and its type.'],
	[/weight/i, 'Check the weight of the package in kilograms.'],
	[/width|height|length|optionsseat/i, 'Check the package dimensions in centimeters.'],
	[/scansheet/i, 'Check the registry: it may be printed or deleted.'],
	[/date/i, 'Check the date.'],
	[/recipientaddress|warehouse/i, 'Choose the branch from the list again.'],
];

export function adviceFor(codes: string[], messages: string[]): string {
	for (const code of codes) if (BY_CODE[code]) return BY_CODE[code];
	const text = messages.join(' ');
	for (const [pattern, advice] of BY_WORDS) if (pattern.test(text)) return advice;
	return 'Check the values in the node against the message above.';
}

// The invented world of the stand-in. All people, companies and addresses are made up. The names
// of cities and the shape of the data follow the public directory of Nova Poshta.
const id = (group, number) =>
	`${String(group).padStart(8, '0')}-0000-4000-8000-${String(number).padStart(12, '0')}`;

export const KEY = 'stand-in-key-0001';

export const cities = [
	['Київ', 'Київська', 'місто'],
	['Львів', 'Львівська', 'місто'],
	['Одеса', 'Одеська', 'місто'],
	['Миколаїв', 'Миколаївська', 'місто'],
	['Миколаївка', 'Одеська', 'село'],
	['Миколаївка', 'Донецька', 'місто'],
	['Полтава', 'Полтавська', 'місто'],
	// Enough small places to need a second page of the list.
	...Array.from({ length: 120 }, (_, index) => [`Прикладне-${index + 1}`, 'Полтавська', 'село']),
].map(([name, area, type], index) => ({
	Ref: id(1, index + 1),
	Description: name,
	AreaDescription: area,
	SettlementTypeDescription: type,
}));

const BRANCH_TYPE = '841339c7-591a-42e2-8233-7a0a00f0ed6f';
const LOCKER_TYPE = 'f9316480-5f2d-425d-bc2c-ac7cd29decf0';

function branch(city, number, more = {}) {
	const isLocker = more.TypeOfWarehouse === LOCKER_TYPE;
	return {
		Ref: id(2, city * 1000 + number + (isLocker ? 500 : 0)),
		Number: String(number),
		CityRef: id(1, city),
		Description: `${isLocker ? 'Поштомат' : 'Відділення'} №${number}: вул. Прикладна, ${number}`,
		ShortAddress: `${cities[city - 1].Description}, Прикладна, ${number}`,
		TypeOfWarehouse: BRANCH_TYPE,
		CategoryOfWarehouse: 'Branch',
		TotalMaxWeightAllowed: '1000',
		PlaceMaxWeightAllowed: '0',
		ReceivingLimitationsOnDimensions: { Width: 170, Height: 170, Length: 300 },
		WarehouseStatus: 'Working',
		DenyToSelect: '0',
		Latitude: '50.45',
		Longitude: '30.52',
		Schedule: { Monday: '08:00-20:00' },
		...more,
	};
}

const locker = {
	TypeOfWarehouse: LOCKER_TYPE,
	CategoryOfWarehouse: 'Postomat',
	PlaceMaxWeightAllowed: '20',
	TotalMaxWeightAllowed: '20',
	ReceivingLimitationsOnDimensions: { Width: 40, Height: 30, Length: 60 },
};

export const branches = [
	...Array.from({ length: 130 }, (_, index) => branch(1, index + 1)),
	branch(2, 1),
	branch(2, 2, { PlaceMaxWeightAllowed: '30', TotalMaxWeightAllowed: '30' }),
	branch(2, 3, { WarehouseStatus: 'TemporarilyClosed' }),
	// A branch and a locker with the same number.
	branch(2, 5),
	branch(2, 5, locker),
	branch(2, 77, locker),
	branch(3, 1),
	branch(7, 1),
];

export const streets = [
	{ Ref: id(3, 1), CityRef: id(1, 2), Description: 'Прикладна', StreetsType: 'вул.' },
	{ Ref: id(3, 2), CityRef: id(1, 2), Description: 'Зразкова', StreetsType: 'вул.' },
	{ Ref: id(3, 3), CityRef: id(1, 1), Description: 'Прикладна', StreetsType: 'вул.' },
];

export const sender = {
	Ref: id(4, 1),
	Description: 'Крамниця Приклад ФОП',
	CounterpartyType: 'Organization',
	EDRPOU: '',
};

export const contacts = () => [
	{
		Ref: id(5, 1),
		CounterpartyRef: sender.Ref,
		Description: 'Приклад Олег Іванович',
		FirstName: 'Олег',
		MiddleName: 'Іванович',
		LastName: 'Приклад',
		Phones: '380670000001',
		Email: '',
	},
];

export const senderAddress = {
	Ref: id(6, 1),
	CityRef: id(1, 1),
	CityDescription: 'Київ',
	Description: 'вул. Прикладна, 10',
};

export const SENDER = sender.Ref;
export const CONTACT = id(5, 1);

export { id };

import type { INodeProperties } from 'n8n-workflow';
import { listFields, picker, show, simplifyField } from './common';

const operation = (resource: string, action: string, description: string): INodeProperties => ({
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: [resource] } },
	options: [{ name: 'Get Many', value: 'getAll', action, description }],
	default: 'getAll',
});

export const directoryFields: INodeProperties[] = [
	operation('city', 'Get many cities', 'Find cities with Nova Poshta branches. Reads only.'),
	operation(
		'branch',
		'Get many branches',
		'Find branches and parcel lockers of a city. Reads only.',
	),
	operation('street', 'Get many streets', 'Find streets for courier delivery. Reads only.'),

	{
		displayName: 'City Name',
		name: 'search',
		type: 'string',
		default: '',
		placeholder: 'e.g. Львів',
		description: 'The beginning of the city name in Ukrainian. Leave empty to get all cities.',
		displayOptions: show('city', ['getAll']),
	},
	picker({
		displayName: 'City',
		name: 'city',
		description: 'The city to search in',
		method: 'searchCities',
		displayOptions: { show: { resource: ['branch', 'street'], operation: ['getAll'] } },
		other: { displayName: 'By Name', name: 'name', placeholder: 'e.g. Львів' },
	}),
	{
		displayName: 'Street Name',
		name: 'search',
		type: 'string',
		default: '',
		placeholder: 'e.g. Шевченка',
		description: 'A part of the street name in Ukrainian',
		displayOptions: show('street', ['getAll']),
	},
	...listFields('city', ['getAll']),
	...listFields('branch', ['getAll']),
	...listFields('street', ['getAll']),
	simplifyField('city', ['getAll']),
	simplifyField('branch', ['getAll']),
	simplifyField('street', ['getAll']),
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show('branch', ['getAll']),
		options: [
			{
				displayName: 'Address or Number Contains',
				name: 'search',
				type: 'string',
				default: '',
				description: 'Text to look for in the address or the number of the branch',
			},
			{
				displayName: 'Kind',
				name: 'kind',
				type: 'options',
				default: 'all',
				description: 'Which delivery points to return',
				options: [
					{ name: 'All', value: 'all' },
					{ name: 'Branches', value: 'branch' },
					{ name: 'Parcel Lockers', value: 'locker' },
				],
			},
		],
	},
];

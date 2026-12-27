import type { INodeProperties } from 'n8n-workflow';
import { show, simplifyField } from './common';

export const trackingFields: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['tracking'] } },
		options: [
			{
				name: 'Get Status',
				value: 'getStatus',
				action: 'Get the status of parcels',
				description:
					'Get where parcels are now, by waybill number. All input items are asked for together, 100 numbers per request. Reads only.',
			},
		],
		default: 'getStatus',
	},
	{
		displayName: 'Waybill Numbers',
		name: 'trackingNumbers',
		type: 'string',
		default: '',
		required: true,
		placeholder: 'e.g. 20450000000001',
		description: 'One number, or several separated by commas',
		displayOptions: show('tracking', ['getStatus']),
	},
	simplifyField('tracking', ['getStatus']),
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show('tracking', ['getStatus']),
		options: [
			{
				displayName: 'Phone',
				name: 'phone',
				type: 'string',
				default: '',
				placeholder: 'e.g. 0671234567',
				description:
					'The phone of the sender or the recipient. With it Nova Poshta returns more details.',
			},
		],
	},
];

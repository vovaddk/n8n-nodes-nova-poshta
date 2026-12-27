import type { INodeProperties } from 'n8n-workflow';
import { binaryField, changeNotice, listFields, picker, show, simplifyField } from './common';

export const registryFields: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['registry'] } },
		options: [
			{
				name: 'Add Waybills',
				value: 'addWaybills',
				action: 'Add waybills to a registry',
				description:
					'Put waybills in a new or an existing registry, to hand them over with one scan. Changes the account.',
			},
			{
				name: 'Delete',
				value: 'delete',
				action: 'Delete a registry',
				description: 'Delete a registry. Its waybills stay. This cannot be undone.',
			},
			{
				name: 'Download',
				value: 'download',
				action: 'Download a registry',
				description: 'Get a registry as a PDF file. A printed registry can no longer be changed.',
			},
			{
				name: 'Get',
				value: 'get',
				action: 'Get a registry',
				description: 'Get one registry. Reads only.',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				action: 'Get many registries',
				description: 'List the registries of the account. Reads only.',
			},
			{
				name: 'Remove Waybills',
				value: 'removeWaybills',
				action: 'Remove waybills from a registry',
				description: 'Take waybills out of a registry. Changes the account.',
			},
		],
		default: 'getAll',
	},
	changeNotice('registry', ['delete'], 'This deletes the registry. Its waybills are not deleted.'),
	picker({
		displayName: 'Registry',
		name: 'registry',
		description: 'The registry to work with',
		method: 'searchRegistries',
		displayOptions: show('registry', ['delete', 'download', 'get', 'removeWaybills']),
	}),
	{
		displayName: 'Waybill Numbers',
		name: 'waybillNumbers',
		type: 'string',
		default: '',
		required: true,
		placeholder: 'e.g. 20450000000001, 20450000000002',
		description: 'Numbers or IDs separated by commas. Numbers are looked for in the last 30 days.',
		displayOptions: show('registry', ['addWaybills', 'removeWaybills']),
	},
	picker({
		displayName: 'Existing Registry',
		name: 'targetRegistry',
		description: 'The registry to add to. Leave empty to create a new one.',
		method: 'searchRegistries',
		required: false,
		displayOptions: show('registry', ['addWaybills']),
	}),
	binaryField('registry', ['download']),
	...listFields('registry', ['getAll']),
	simplifyField('registry', ['get', 'getAll']),
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show('registry', ['addWaybills']),
		options: [
			{
				displayName: 'Registry Date',
				name: 'registryDate',
				type: 'dateTime',
				default: '',
				description: 'The day of the handover. Today when not set.',
			},
		],
	},
];

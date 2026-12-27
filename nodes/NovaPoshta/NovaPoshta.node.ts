import {
	NodeConnectionTypes,
	NodeOperationError,
	type IExecuteFunctions,
	type INodeExecutionData,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';
import * as lists from './actions/lists';
import * as registry from './actions/registry';
import { track } from './actions/tracking';
import * as waybill from './actions/waybill';
import { contactFields } from './descriptions/contact';
import { directoryFields } from './descriptions/directory';
import { registryFields } from './descriptions/registry';
import { trackingFields } from './descriptions/tracking';
import { waybillFields } from './descriptions/waybill';
import * as listSearch from './methods/listSearch';
import { WaybillLookup } from './shared/duplicates';
import { ItemContext } from './shared/params';

type Action = (item: ItemContext, lookup: WaybillLookup) => Promise<INodeExecutionData[]>;

const ACTIONS: Record<string, Action> = {
	'city:getAll': lists.cities,
	'branch:getAll': lists.branches,
	'street:getAll': lists.streets,
	'sender:getAll': lists.senders,
	'sender:getAddresses': lists.senderAddresses,
	'contact:getAll': lists.contacts,
	'contact:create': lists.createContact,
	'contact:update': lists.updateContact,
	'contact:delete': lists.deleteContact,
	'waybill:create': waybill.create,
	'waybill:update': waybill.update,
	'waybill:delete': waybill.remove,
	'waybill:get': waybill.get,
	'waybill:getAll': waybill.getAll,
	'waybill:downloadLabel': waybill.downloadLabel,
	'waybill:estimate': waybill.estimate,
	'registry:addWaybills': registry.addWaybills,
	'registry:removeWaybills': registry.removeWaybills,
	'registry:get': registry.get,
	'registry:getAll': registry.getAll,
	'registry:delete': registry.remove,
	'registry:download': registry.downloadFile,
};

export class NovaPoshta implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Nova Poshta',
		name: 'novaPoshta',
		icon: {
			light: 'file:../../icons/novaPoshta.svg',
			dark: 'file:../../icons/novaPoshta.dark.svg',
		},
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Create waybills and labels, track parcels, find branches and prices of Nova Poshta',
		defaults: { name: 'Nova Poshta' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'novaPoshtaApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Branch', value: 'branch' },
					{ name: 'City', value: 'city' },
					{ name: 'Contact', value: 'contact' },
					{ name: 'Registry', value: 'registry' },
					{ name: 'Sender', value: 'sender' },
					{ name: 'Street', value: 'street' },
					{ name: 'Tracking', value: 'tracking' },
					{ name: 'Waybill', value: 'waybill' },
				],
				default: 'waybill',
			},
			...waybillFields,
			...trackingFields,
			...directoryFields,
			...contactFields,
			...registryFields,
		],
	};

	methods = { listSearch };

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const memory = new Map<string, Promise<unknown>>();
		const items = this.getInputData().map((_, index) => new ItemContext(this, index, memory));

		/** An item that did not succeed becomes a message in the output, or ends the run. */
		const reject = (item: ItemContext, cause: unknown): INodeExecutionData => {
			// Always a new error: several items can share one cause, and each has its own number.
			const known = cause instanceof NodeOperationError ? cause : undefined;
			const error = new NodeOperationError(this.getNode(), known?.message ?? (cause as Error), {
				itemIndex: item.index,
				description: known?.description ?? undefined,
			});
			if (!this.continueOnFail()) throw error;
			return {
				json: { error: error.message, advice: error.description ?? null },
				error,
				pairedItem: { item: item.index },
			};
		};

		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		if (resource === 'tracking') return [await track(items, reject)];

		const action = ACTIONS[`${resource}:${operation}`];
		if (!action) {
			throw new NodeOperationError(
				this.getNode(),
				`The operation "${operation}" is not available for "${resource}"`,
			);
		}

		const lookup = new WaybillLookup();
		const output: INodeExecutionData[] = [];
		for (const item of items) {
			try {
				output.push(...(await action(item, lookup)));
			} catch (cause) {
				output.push(reject(item, cause));
			}
		}
		return [output];
	}
}

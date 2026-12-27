import type { IDisplayOptions, INodeProperties } from 'n8n-workflow';

export const REF_EXAMPLE = 'e.g. 8d5a980d-391c-11dd-90d9-001a92567626';

const REF_PATTERN = '^\\s*[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\s*$';

export const show = (resource: string, operation: string[], more = {}): IDisplayOptions => ({
	show: { resource: [resource], operation, ...more },
});

interface PickerOptions {
	displayName: string;
	name: string;
	description: string;
	method: string;
	displayOptions: IDisplayOptions;
	required?: boolean;
	/** The third way to choose, next to the list and the ID. */
	other?: { displayName: string; name: string; placeholder: string; hint?: string };
}

/** A field that offers a searchable list, an ID and, where it makes sense, a name or a number. */
export function picker({
	displayName,
	name,
	description,
	method,
	displayOptions,
	required = true,
	other,
}: PickerOptions): INodeProperties {
	return {
		displayName,
		name,
		type: 'resourceLocator',
		default: { mode: 'list', value: '' },
		required,
		description,
		displayOptions,
		modes: [
			{
				displayName: 'From List',
				name: 'list',
				type: 'list',
				typeOptions: { searchListMethod: method, searchable: true },
			},
			...(other ? [{ ...other, type: 'string' as const }] : []),
			{
				displayName: 'By ID',
				name: 'id',
				type: 'string',
				placeholder: REF_EXAMPLE,
				validation: [
					{
						type: 'regex',
						properties: { regex: REF_PATTERN, errorMessage: 'This is not a Nova Poshta ID' },
					},
				],
			},
		],
	};
}

export function listFields(resource: string, operation: string[]): INodeProperties[] {
	return [
		{
			displayName: 'Return All',
			name: 'returnAll',
			type: 'boolean',
			default: false,
			description: 'Whether to return all results or only up to a given limit',
			displayOptions: show(resource, operation),
		},
		{
			displayName: 'Limit',
			name: 'limit',
			type: 'number',
			typeOptions: { minValue: 1 },
			default: 50,
			description: 'Max number of results to return',
			displayOptions: show(resource, operation, { returnAll: [false] }),
		},
	];
}

export const simplifyField = (resource: string, operation: string[]): INodeProperties => ({
	displayName: 'Simplify',
	name: 'simplify',
	type: 'boolean',
	default: true,
	description: 'Whether to return a simplified version of the response instead of the raw data',
	displayOptions: show(resource, operation),
});

export const binaryField = (resource: string, operation: string[]): INodeProperties => ({
	displayName: 'Put Output File in Field',
	name: 'binaryPropertyName',
	type: 'string',
	default: 'data',
	required: true,
	hint: 'The name of the output binary field to put the file in',
	displayOptions: show(resource, operation),
});

/** Marks the operations that change something in the Nova Poshta account. */
export const changeNotice = (
	resource: string,
	operation: string[],
	text: string,
): INodeProperties => ({
	displayName: text,
	name: `${operation[0]}Notice`,
	type: 'notice',
	default: '',
	displayOptions: show(resource, operation),
});

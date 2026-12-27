import {
	ApplicationError,
	type ICredentialDataDecryptedObject,
	type ICredentialTestRequest,
	type ICredentialType,
	type IHttpRequestOptions,
	type INodeProperties,
} from 'n8n-workflow';

/** The print pages take the key inside the address. Nodes write this mark, never the key. */
const KEY_MARK = '{apiKey}';

const DEFAULT_API_URL = 'https://api.novaposhta.ua/v2.0/json/';
const DEFAULT_PRINT_URL = 'https://my.novaposhta.ua';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function startsWithBase(url: string, base: string): boolean {
	const prefix = base.replace(/\/+$/, '');
	return url === prefix || url.startsWith(`${prefix}/`);
}

export class NovaPoshtaApi implements ICredentialType {
	name = 'novaPoshtaApi';

	displayName = 'Nova Poshta API';

	icon = {
		light: 'file:../icons/novaPoshta.svg',
		dark: 'file:../icons/novaPoshta.dark.svg',
	} as const;

	documentationUrl = 'https://github.com/vovaddk/n8n-nodes-nova-poshta#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Create it in the Nova Poshta business cabinet under Settings > Security > API keys. The key gives full access to your shipments.',
		},
		{
			displayName: 'API URL',
			name: 'apiUrl',
			type: 'string',
			default: DEFAULT_API_URL,
			description:
				'Change it only to work with a test server. The key is sent to this address, so use HTTPS outside your own computer.',
		},
		{
			displayName: 'Print URL',
			name: 'printUrl',
			type: 'string',
			default: DEFAULT_PRINT_URL,
			description: 'Where labels and registries are downloaded from',
		},
	];

	/**
	 * The only place where the key is added to a request. It is added only to requests for the two
	 * addresses above, so a workflow cannot send the key anywhere else with this credential.
	 */
	authenticate = async (
		credentials: ICredentialDataDecryptedObject,
		options: IHttpRequestOptions,
	): Promise<IHttpRequestOptions> => {
		const apiKey = text(credentials.apiKey);
		const url = `${options.baseURL ?? ''}${options.url}`;

		// The API address comes first: on a test server both can have the same beginning.
		if (startsWithBase(url, text(credentials.apiUrl) || DEFAULT_API_URL)) {
			const body = options.body && typeof options.body === 'object' ? options.body : {};
			return { ...options, baseURL: undefined, url, body: { ...body, apiKey } };
		}
		if (startsWithBase(url, text(credentials.printUrl) || DEFAULT_PRINT_URL)) {
			return {
				...options,
				baseURL: undefined,
				url: url.split(KEY_MARK).join(encodeURIComponent(apiKey)),
			};
		}
		throw new ApplicationError(
			'This credential only works with the Nova Poshta addresses set in it',
		);
	};

	/** Nova Poshta answers a wrong key with HTTP 200, so the body decides. */
	test: ICredentialTestRequest = {
		request: {
			method: 'POST',
			url: '={{$credentials.apiUrl || "https://api.novaposhta.ua/v2.0/json/"}}',
			body: {
				modelName: 'CounterpartyGeneral',
				calledMethod: 'getCounterparties',
				methodProperties: { CounterpartyProperty: 'Sender', Page: '1' },
			},
			json: true,
			disableFollowRedirect: true,
		},
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'success',
					value: false,
					message:
						'Nova Poshta did not accept this key. Copy it again from the business cabinet and check that it has not expired.',
				},
			},
		],
	};
}

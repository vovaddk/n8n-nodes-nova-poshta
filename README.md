# n8n-nodes-nova-poshta

[![CI](https://github.com/vovaddk/n8n-nodes-nova-poshta/actions/workflows/ci.yml/badge.svg)](https://github.com/vovaddk/n8n-nodes-nova-poshta/actions/workflows/ci.yml)

n8n nodes for [Nova Poshta](https://novaposhta.ua), a delivery company in Ukraine. Turn an order into a waybill with a label, follow parcels, and start a workflow when a parcel arrives.

> **Unofficial.** This project is not made, checked or supported by Nova Poshta or n8n. Their names belong to their owners.
>
> **Not tested with the real Nova Poshta API yet.** All tests use a stand-in server that I wrote from open-source clients and public descriptions of the API. [Try it yourself](#check-it-with-your-own-key) with one parcel before you trust it with orders.

![Five ready workflows, drawn from their files](docs/workflows.png)

## What is special

- **One order, one waybill.** If the answer of Nova Poshta gets lost, the node looks for the waybill by the order number before it creates anything. [When this is guaranteed and when not](#duplicates).
- **Errors you can act on.** Nova Poshta reports errors with HTTP 200 and short technical texts. The node turns them into a failed item with a message and an advice.
- **Mistakes are found before the request.** Phone, names, weight, size, cash on delivery and the limits of the chosen branch or locker are checked first, and all problems are listed at once.
- **A trigger that reports changes only.** It remembers the last status of every parcel. [Its limits](#nova-poshta-trigger) are written down too.
- **Lists with search** for cities, branches, streets, senders, contacts, registries and waybills. Or use names and numbers from your data: `Львів` and `Відділення №5` work.
- **Labels as PDF files**, ready for a printer, a disk or an email node.
- **No runtime dependencies.**

![Results of the nodes against the stand-in](docs/results.png)

## Install

The package is not on npm yet. Build it and put it in the folder of community nodes of your own n8n:

```bash
npm ci
npm run build
npm pack
mkdir -p ~/.n8n/nodes
npm install --prefix ~/.n8n/nodes --omit=peer --ignore-scripts ./n8n-nodes-nova-poshta-0.1.0.tgz
```

Start n8n with `N8N_UNVERIFIED_PACKAGES_ENABLED=true`: n8n 3 does not load community packages that n8n has not verified without it. Then search for "Nova Poshta" in the node panel. With Docker, run the last command inside the container, where the folder is `/home/node/.n8n/nodes`.

After the package is published, use **Settings → Community nodes → Install** and the name `n8n-nodes-nova-poshta`.

## Credentials

1. Open the business cabinet of Nova Poshta, **Settings → Security**, and create an API key.
2. In n8n create the credential **Nova Poshta API** and paste the key.
3. The **Test** button asks Nova Poshta for your sender. A wrong key gives a red message.

The key gives full access to your shipments. It is stored only in the n8n credential. The credential adds it to requests for the two addresses written in it and to nothing else. It is taken out of every error text and is never logged. Nova Poshta wants the key inside the address when a label is downloaded, so a proxy between n8n and the internet could see it in its own log.

n8n saves the data of executions. Names and phones from your orders stay there as long as your n8n settings say.

## Nova Poshta node

| Resource | Operations                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------- |
| Waybill  | **Create**, **update**, **delete**, get, get many, download label, estimate price and date                          |
| Tracking | Get status, up to 100 numbers in one request                                                                        |
| Registry | **Add waybills** (creates a registry when none is chosen), **remove waybills**, **delete**, get, get many, download |
| Contact  | **Create**, **update**, **delete**, get many                                                                        |
| Sender   | Get many, get addresses                                                                                             |
| City     | Get many                                                                                                            |
| Branch   | Get many: branches and parcel lockers                                                                               |
| Street   | Get many                                                                                                            |

Operations in **bold** change your account, and the node says so when you choose them.

### Create a waybill

You need a sender, a recipient (a private person), a city and a branch, a locker or a home address, the contents, the weight, the size and the declared value. **Order Reference** is required: it is saved in the waybill and protects from duplicates.

Cash on delivery works in two ways: a money transfer, or payment control for businesses with a contract. It must not be above the declared value.

The answer:

| Field                  | Meaning                                                    |
| ---------------------- | ---------------------------------------------------------- |
| `number`, `ref`        | The number for the recipient and the internal identifier   |
| `cost`                 | Price of delivery in hryvnias                              |
| `estimatedDelivery`    | Expected day                                               |
| `alreadyExisted`       | This order already had a waybill, nothing new was created  |
| `foundAfterLostAnswer` | The answer was lost, and the waybill was found in the list |

### States

Nova Poshta has more than twenty status codes. The nodes keep the code and add one simple state:

| State       | Codes                                     |
| ----------- | ----------------------------------------- |
| `created`   | 1                                         |
| `inTransit` | 4, 5, 6, 12, 15, 41, 101, 104, 111, 112   |
| `atBranch`  | 7, 8, 107                                 |
| `received`  | 9, 10, 11, 106                            |
| `refused`   | 103                                       |
| `returning` | 102, 105                                  |
| `lost`      | 124                                       |
| `deleted`   | 2                                         |
| `notFound`  | 3                                         |
| `unknown`   | Any other code. The original text is kept |

### Errors, repeats and speed

- Turn on **Settings → On Error → Continue** and a bad item does not stop the others. It comes out with `error` and `advice`.
- A request that only reads is sent up to 4 times with growing pauses. So are changes that do no harm when they are made twice, such as an update or saving the same recipient. A new waybill, contact or registry is sent again only when Nova Poshta certainly did not process it.
- If the answer to a change is lost, the message says that the change may have been made.
- Requests with one key go at least 200 ms apart, and when Nova Poshta asks to slow down, all of them wait. This works inside one n8n process: several workers do not know about each other.

## Nova Poshta Trigger

Checks parcels on your schedule and starts the workflow for each parcel with a new state. Watch all waybills of the account or a list of numbers. Numbers go in batches of 100.

- The first check only remembers the statuses. Turn on **Report First Check** to get them too.
- If Nova Poshta does not answer, nothing is forgotten: the next check finds the same changes.
- With **All Waybills of the Account** a parcel is followed until it is received, or until nothing has changed for 60 days. With **Chosen Waybill Numbers** it is followed while its number is in the field. A number that you add later is reported at once with its current state.
- Every event has `previousState` and `eventId`.

What it cannot do:

- It sees the status at the time of the check. If a parcel goes through two statuses between checks, you get the last one.
- Some versions of n8n do not save the memory of a check that found nothing. Then the first scheduled check after publishing, or after a restart before the first event, counts as the first one again, and a change just before it is not reported.
- If n8n stops at the exact moment between saving a change and running the workflow, that event can be lost or come twice.
- n8n gives a check 45 seconds. When Nova Poshta is slow, the trigger stops in time and continues with the other parcels in the next check. If even the list of waybills does not fit in this time, the check ends with an error: lower **Created in the Last Days**.

If a missed or a repeated message matters, use `eventId` with the **Remove Duplicates** node, and the daily report below as a second look.

## Duplicates

The node does this for every order:

1. Looks in your list of waybills for one with the same order reference. If it is there, returns it.
2. Sends the request once.
3. If the answer is lost, looks in the list again after 1.5, 3 and 6 seconds.
4. If it is still not there, stops with "It is not known whether the waybill was created". For the next 3 minutes the same order gets this message again instead of a new request, because the list can be late. After that the node starts from step 1.

**There is no second waybill** when all of this is true:

- the same order always has the same reference, and nobody changes it, neither in the business cabinet nor with **Update**;
- the waybill is not older than **Search Last Days** (14 by default);
- all waybills for your orders are created by one n8n process;
- Nova Poshta shows a new waybill in the list within 3 minutes.

**There can be a second one** when:

- two n8n workers, or n8n and another program, create a waybill for the same order at about the same time. Nova Poshta has no key against repeats, so the node cannot prevent this. Let one worker handle the workflow that creates waybills;
- an answer was lost, n8n was restarted, and you ran the order again before the waybill appeared in the list. The 3 minutes are remembered only while n8n runs.

If you delete a waybill in the business cabinet and want a new one for the same order, wait 3 minutes too. After a deletion with this node there is no need to wait.

## Ready workflows

Import a file from [`workflows`](workflows) and follow the yellow note inside. Messages go to an address that does not exist: replace that node with Telegram, email or your CRM.

| File                                                          | What it does                                                                                                     |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`order-to-waybill`](workflows/order-to-waybill.json)         | Takes an order from a webhook, creates a waybill, downloads the label, answers with the number                   |
| [`parcel-arrived`](workflows/parcel-arrived.json)             | Sends a message when a parcel arrives or is refused                                                              |
| [`uncollected-reminder`](workflows/uncollected-reminder.json) | Every morning finds parcels that have waited for more than 3 days                                                |
| [`daily-report`](workflows/daily-report.json)                 | Every evening counts parcels by state                                                                            |
| [`evening-registry`](workflows/evening-registry.json)         | Puts today's waybills in one registry and downloads it                                                           |
| [`ai-assistant`](workflows/ai-assistant.json)                 | A chat that tracks parcels, finds branches and calculates prices. The tool that creates waybills is switched off |

### AI agents

The node works as a tool. The description of every operation says whether it only reads or changes the account. Give an agent a separate node for each operation, not one node with a free choice. A sentence such as "wait for a clear yes" in the prompt is a request to the model, not a lock. If an agent may create or delete waybills, trust everyone who can write to it, or put a human approval step of n8n before the tool. Creating with a reference that exists returns that waybill, so such an agent can also show the numbers of other orders.

## What is checked

|                                                   | How                                                                                                                                                                                                                                                        |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every operation, the trigger, the ready workflows | Unit tests run the built nodes against the stand-in over HTTP                                                                                                                                                                                              |
| Lost and broken answers, limits, errors           | The stand-in loses an answer after creating a waybill, sends it late or broken, closes the connection, shows new waybills late, asks to slow down                                                                                                          |
| Real n8n                                          | The [CI job](.github/workflows/ci.yml) installs the packed package in n8n 2.50.20 and 3.7.6 and runs five workflows, with a lost answer, a restart and a search for the key in the log and the database. The badge above shows whether the last run passed |
| The rules of n8n for community nodes              | The official linter in strict mode, without warnings                                                                                                                                                                                                       |

Not checked:

- the real Nova Poshta API;
- the AI workflow with a real model. CI only checks that n8n makes the tool and imports the workflow;
- installation from the n8n screen, because the package is not on npm;
- n8n with several workers.

### What is assumed about the API

The official documentation was not available to my tools, so these points come from open-source clients. They are the first places to look if something does not work:

- the order reference goes to `InfoRegClientBarcodes` and comes back in `getDocumentList`. The protection from duplicates depends on this;
- the list shows a new waybill within 3 minutes;
- saving a known recipient again returns the same person;
- the addresses of the print pages and the label formats;
- the meaning of the status codes in the table above;
- the limits of parcel lockers when the directory does not state them: 20 kg, 60×40×30 cm.

## Check it with your own key

It takes about ten minutes. Use a test workflow, not your real one.

1. Create the credential and press **Test**.
2. **City → Get Many** with `Львів`, then **Waybill → Estimate**. Nothing is created. Compare the price with the calculator on the Nova Poshta site.
3. **Tracking → Get Status** with a number you know.
4. **Waybill → Create** for yourself, with a small declared value and the order reference `test-1`. Find it in the business cabinet and check the names, the size and the price.
5. **Wait 4 minutes** and run the same node again. Earlier it answers from its own memory, later it has to find the waybill in the list of Nova Poshta, and this is what you check. It must return the same number with `alreadyExisted: true`. If it creates a second waybill, delete both and do not use the node: please [open an issue](https://github.com/vovaddk/n8n-nodes-nova-poshta/issues).
6. **Waybill → Download Label** and look at the PDF.
7. **Waybill → Delete**, and check in the cabinet that it is gone. Do not hand anything over.

Do not put your key, phone numbers or waybill numbers in an issue.

## Development

Node.js 22 or newer.

```bash
npm ci
npm test            # build and unit tests
npm run lint
npm run format:check
npm run mock        # the stand-in on http://127.0.0.1:5699
npm run test:e2e    # needs Docker, starts a real n8n
```

To use the stand-in from n8n, set **API URL** to `http://127.0.0.1:5699/v2.0/json/`, **Print URL** to `http://127.0.0.1:5699` and the key to `stand-in-key-0001`. All people, streets and branches in it are made up.

`nodes/NovaPoshta/shared` has the parts worth reading first: `client.ts` (sending and repeating), `duplicates.ts` (one order, one waybill) and `changes.ts` (what the trigger reports).

[`publish.yml`](.github/workflows/publish.yml) is ready to publish with provenance from GitHub Actions. It has not been used yet.

## Other packages

npm also has `n8n-nodes-novaposhta` by another author. This package is a separate project and shares no code with it.

## License

[MIT](LICENSE)

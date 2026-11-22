import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformArcusClient } from '../src/arcus/platform-client.js';
import type { ArcusAttributes } from '../src/arcus/types.js';
import { ArcusErrorReply } from '../src/arcus/types.js';
import { FakeArcusServer, OK, testConfig, until, quietConsole, type ArcusRequest } from './helpers.js';

type Reply = { messageType: string; attributes: Record<string, unknown> };

describe('PlatformArcusClient', () => {
  let server: FakeArcusServer | undefined;
  let client: PlatformArcusClient | undefined;
  before(quietConsole);
  afterEach(async () => {
    // Stop the client first so it doesn't try to reconnect to the stopped server
    (client as unknown as { bridge?: { disconnect(): void } } | undefined)?.bridge?.disconnect();
    await server?.stop();
    server = client = undefined;
  });

  /** Start a fake server and a client in client-bridge mode (token + place, sends SetActivePlace) */
  async function connect(respond: (req: ArcusRequest) => Reply | undefined) {
    server = new FakeArcusServer((req) => respond(req) ?? OK);
    const url = await server.start();
    client = new PlatformArcusClient(testConfig({ arcusBridgeUrl: url, arcusAuthToken: 'token', arcusPlaceId: 'place-1' }));
    return { server, client };
  }

  describe('attributes', () => {
    it("keeps attributes from the device's own capabilities, including string lists, maps and device settings", async () => {
      const { client } = await connect((req) => req.messageType === 'place:ListDevices'
        ? { messageType: 'place:ListDevicesResponse', attributes: { devices: [{
            'base:address': 'DRIV:dev:d1',
            'base:caps': ['base', 'dev', 'devadv', 'motdoor', 'leakh2o', 'therm', 'devsettings'],
            'dev:name': 'Garage',
            'motdoor:doorstate': 'OPEN',
            'leakh2o:state': 'LEAK',
            'therm:supportedmodes': ['HEAT', 'COOL'],
            'therm:schedule': [{ not: 'strings' }],
            'devadv:errors': { ERR_OBSTRUCTION: 'Door obstructed' },
            'devadv:protocolAttrs': { nested: { not: 'strings' } },
            'devsettings:params': [{ paramId: 'ledMode', type: 'enum', values: { '0': 'Off', '1': 'On' }, value: 1 }],
            'swit:state': 'ON',
          }] } }
        : undefined);
      await client.connect();

      const [device] = await client.listDevices();
      assert.equal(device.name, 'Garage');
      assert.equal(device.attributes['motdoor:doorstate'], 'OPEN');
      assert.equal(device.attributes['leakh2o:state'], 'LEAK');
      assert.deepEqual(device.attributes['therm:supportedmodes'], ['HEAT', 'COOL']);
      assert.equal('therm:schedule' in device.attributes, false, 'kept a non-string list');
      assert.deepEqual(device.attributes['devadv:errors'], { ERR_OBSTRUCTION: 'Door obstructed' });
      assert.equal('devadv:protocolAttrs' in device.attributes, false, 'kept a non-string map');
      assert.deepEqual(device.attributes['devsettings:params'], [{ paramId: 'ledMode', type: 'enum', values: { '0': 'Off', '1': 'On' }, value: 1 }]);
      assert.equal('swit:state' in device.attributes, false, 'kept an attribute from a capability the device lacks');
    });

    it('keeps attributes of capability instances, such as the buttons on a remote', async () => {
      const { client } = await connect((req) => req.messageType === 'place:ListDevices'
        ? { messageType: 'place:ListDevicesResponse', attributes: { devices: [{
            'base:address': 'DRIV:dev:rm1',
            'base:caps': ['base', 'dev', 'pres'],
            'base:instances': { button1: ['but'], home: ['but'], broken: 'but' },
            'but:state:button1': 'RELEASED',
            'but:statechanged:home': 1700000000000,
            'but:state:button9': 'RELEASED',
            'but:state:broken': 'RELEASED',
            'swit:state:button1': 'ON',
            'pres:presence': 'PRESENT',
          }] } }
        : undefined);
      await client.connect();

      const [device] = await client.listDevices();
      assert.deepEqual(device.instances, { button1: ['but'], home: ['but'] });
      assert.equal(device.attributes['but:state:button1'], 'RELEASED');
      assert.equal(device.attributes['but:statechanged:home'], 1700000000000);
      assert.equal(device.attributes['pres:presence'], 'PRESENT');
      assert.equal('but:state:button9' in device.attributes, false, 'kept an attribute of an unknown instance');
      assert.equal('but:state:broken' in device.attributes, false, 'kept an attribute of a malformed instance');
      assert.equal('swit:state:button1' in device.attributes, false, "kept an attribute of a capability the instance lacks");
    });

    it('names a device with a blank name by its address', async () => {
      const { client } = await connect((req) => req.messageType === 'place:ListDevices'
        ? { messageType: 'place:ListDevicesResponse', attributes: { devices: [
            { 'base:address': 'DRIV:dev:d1', 'base:caps': ['base', 'dev'], 'dev:name': '' },
            { 'base:address': 'DRIV:dev:d2', 'base:caps': ['base', 'dev'] },
          ] } }
        : undefined);
      await client.connect();

      const devices = await client.listDevices();
      assert.deepEqual(devices.map(d => d.name), ['DRIV:dev:d1', 'DRIV:dev:d2']);
    });

    it('throws on a malformed device or scene list instead of returning nothing', async () => {
      const { client } = await connect((req) =>
        req.messageType === 'place:ListDevices' || req.messageType === 'scene:ListScenes'
          ? { messageType: 'Error', attributes: { code: 'boom' } }
          : undefined);
      await client.connect();
      await assert.rejects(client.listDevices(), /no device list/);
      await assert.rejects(client.listScenes(), /no scene list/);
    });

    it('fetches the hub as a device', async () => {
      const { client } = await connect((req) => req.messageType === 'place:GetHub'
        ? { messageType: 'place:GetHubResponse', attributes: { hub: {
            'base:address': 'SERV:LWW-1:hub', 'base:caps': ['base', 'hub', 'hubconn'],
            'hub:name': 'Upstairs Hub', 'hub:model': 'IH200', 'hubconn:state': 'ONLINE',
          } } }
        : undefined);
      await client.connect();
      const hub = await client.getHub();
      assert.equal(hub?.name, 'Upstairs Hub');
      assert.equal(hub?.type, 'IH200');
      assert.equal(hub?.attributes['hubconn:state'], 'ONLINE');
    });

    it('forwards live value changes', async () => {
      const { server, client } = await connect(() => undefined);
      const events: Array<[string, ArcusAttributes]> = [];
      client.onDeviceEvent((address, attrs) => events.push([address, attrs]));
      await client.connect();

      const changes = {
        'devconn:state': 'OFFLINE', 'therm:supportedmodes': ['HEAT'], 'devadv:errors': {},
        'devsettings:params': [{ paramId: 'rampRate', type: 'range', min: 0, max: 99, value: 5 }],
      };
      server.sendEvent('DRIV:dev:d1', 'base:ValueChange', changes);
      await until(() => events.length === 1, 2000, 'value change');
      assert.deepEqual(events[0], ['DRIV:dev:d1', changes]);
    });

    it('reports devices being added and removed, but not other things', async () => {
      const { server, client } = await connect(() => undefined);
      let changes = 0;
      client.onDeviceListChange(() => changes++);
      await client.connect();

      // Events arrive in order, so once the device ones are counted the person one has been seen
      server.sendEvent('SERV:person:p1', 'base:Added', {});
      server.sendEvent('DRIV:dev:d2', 'base:Added', { 'base:address': 'DRIV:dev:d2' });
      server.sendEvent('DRIV:dev:d2', 'base:Deleted', {});
      await until(() => changes === 2, 2000, 'device list changes');
      server.sendEvent('SERV:person:p1', 'base:Deleted', {});
      server.sendEvent('DRIV:dev:d1', 'base:ValueChange', { 'swit:state': 'ON' });
      await new Promise(r => setTimeout(r, 100));
      assert.equal(changes, 2);
    });
  });

  describe('active place', () => {
    const unauthorized = { messageType: 'Error', attributes: { code: 'UnauthorizedRequest' } };

    it('fails startup on an Error reply to SetActivePlace, leaving no reconnect loop', async () => {
      const { server, client } = await connect((req) =>
        req.messageType === 'sess:SetActivePlace' ? unauthorized : undefined);
      await assert.rejects(client.connect(), /SetActivePlace failed/);
      await new Promise(r => setTimeout(r, 1500));
      assert.equal(server.connections, 1);
    });

    it('retries a reconnect whose SetActivePlace fails, then reports connected', async () => {
      // Connection 1 (startup) succeeds, 2 is rejected, 3 succeeds
      const { server, client } = await connect((req) =>
        req.messageType === 'sess:SetActivePlace' && req.connection === 2 ? unauthorized : undefined);
      const changes: boolean[] = [];
      client.onConnectionChange((up) => changes.push(up));
      await client.connect();

      server.dropConnection();
      await until(() => changes.includes(true), 6000, 'reconnect');
      assert.deepEqual(changes, [false, true]);
      assert.equal(server.connections, 3);
    });
  });

  describe('people', () => {
    it('lists people, with a PIN only for the ones that have one at this place', async () => {
      const { client } = await connect((req) => req.messageType === 'place:ListPersons'
        ? { messageType: 'place:ListPersonsResponse', attributes: { persons: [
            { 'base:id': '0000000a-0000-4000-8000-000000000001', 'person:firstName': 'Pat', 'person:lastName': 'Example', 'person:placesWithPin': ['place-1'] },
            { 'base:id': '0000000a-0000-4000-8000-000000000002', 'person:firstName': 'Robin', 'person:lastName': '', 'person:placesWithPin': ['place-2'] },
          ] } }
        : undefined);
      await client.connect();
      assert.deepEqual(await client.listPersons(), [
        { id: '0000000a-0000-4000-8000-000000000001', name: 'Pat Example', hasPin: true },
        { id: '0000000a-0000-4000-8000-000000000002', name: 'Robin', hasPin: false },
      ]);
    });

    it('throws on a malformed person list', async () => {
      const { client } = await connect((req) => req.messageType === 'place:ListPersons'
        ? { messageType: 'Error', attributes: { code: 'boom' } }
        : undefined);
      await client.connect();
      await assert.rejects(client.listPersons(), /no person list/);
    });
  });

  describe('commands and scenes', () => {
    const refused = { messageType: 'Error', attributes: { code: 'request.refused' } };

    it('sends device commands and scene fires to the target address', async () => {
      const { server, client } = await connect(() => undefined);
      await client.connect();
      await client.sendCommand('DRIV:dev:l1', { 'doorlock:lockstate': 'UNLOCKED' });
      await client.fireScene('SERV:scene:p.1');
      const [cmd] = server.requestsOf('base:SetAttributes');
      assert.equal(cmd.destination, 'DRIV:dev:l1');
      assert.deepEqual(cmd.attributes, { 'doorlock:lockstate': 'UNLOCKED' });
      assert.equal(server.requestsOf('scene:Fire')[0].destination, 'SERV:scene:p.1');
    });

    it('waits for a reconnect to send a command sent during it', async () => {
      const { server, client } = await connect(() => undefined);
      const changes: boolean[] = [];
      client.onConnectionChange((up) => changes.push(up));
      await client.connect();

      server.dropConnection();
      await until(() => changes.includes(false), 2000, 'the drop');
      await client.sendCommand('DRIV:dev:l1', { 'doorlock:lockstate': 'UNLOCKED' });
      const [cmd] = server.requestsOf('base:SetAttributes');
      assert.equal(cmd.connection, 2);
      // Sent once the active place was restored
      assert.ok(server.requests.indexOf(server.requestsOf('sess:SetActivePlace')[1]) < server.requests.indexOf(cmd));
    });

    it('rejects a refused device command', async () => {
      const { client } = await connect((req) => (req.messageType === 'base:SetAttributes' ? refused : undefined));
      await client.connect();
      await assert.rejects(client.sendCommand('DRIV:dev:l1', { 'doorlock:lockstate': 'UNLOCKED' }), (err: unknown) =>
        err instanceof ArcusErrorReply && err.code === 'request.refused' && /base:SetAttributes failed/.test(err.message));
    });

    it('rejects a device setting the driver refuses, and accepts one it will send', async () => {
      const setParam = (value: string) => ({ method: 'devsettings:SetParam', args: { paramId: 'rampRate', value } });
      const { client } = await connect((req) => (req.messageType === 'devsettings:SetParam'
        ? { messageType: 'devsettings:SetParamResponse', attributes: { status: req.attributes.value === '500' ? 'INVALID_VALUE' : 'PENDING' } }
        : undefined));
      await client.connect();
      await assert.rejects(client.callMethod('DRIV:dev:d1', setParam('500')), /devsettings:SetParam refused: INVALID_VALUE/);
      await client.callMethod('DRIV:dev:d1', setParam('5'));
    });

    it('rejects a refused scene fire', async () => {
      const { client } = await connect((req) => (req.messageType === 'scene:Fire' ? refused : undefined));
      await client.connect();
      await assert.rejects(client.fireScene('SERV:scene:p.1'), /scene:Fire failed/);
    });
  });

  describe('alarm', () => {
    it('arms directly when nothing is open', async () => {
      const { server, client } = await connect(() => undefined);
      await client.connect();
      await client.armAlarm('ON');
      assert.deepEqual(server.requests.filter(r => r.messageType.startsWith('subalarm:')).map(r => r.messageType), ['subalarm:Arm']);
    });

    it('arms bypassed when sensors are open', async () => {
      const { server, client } = await connect((req) => req.messageType === 'subalarm:Arm'
        ? { messageType: 'Error', attributes: { code: 'security.triggeredDevices' } }
        : undefined);
      await client.connect();
      await client.armAlarm('PARTIAL');
      const sent = server.requests.filter(r => r.messageType.startsWith('subalarm:'));
      assert.deepEqual(sent.map(r => r.messageType), ['subalarm:Arm', 'subalarm:ArmBypassed']);
      assert.deepEqual(sent[1].attributes, { mode: 'PARTIAL' });
    });

    it('rejects other arming and disarming errors', async () => {
      const { client } = await connect((req) => req.messageType.startsWith('subalarm:')
        ? { messageType: 'Error', attributes: { code: 'security.noDevices' } }
        : undefined);
      await client.connect();
      await assert.rejects(client.armAlarm('ON'), /subalarm:Arm failed/);
      await assert.rejects(client.disarmAlarm(), /subalarm:Disarm failed/);
    });

    it('reads bypassed devices from the alarm state', async () => {
      const { client } = await connect((req) => req.messageType === 'base:GetAttributes'
        ? { messageType: 'base:GetAttributesResponse', attributes: {
            'subsecurity:alarmState': 'ARMED', 'subsecurity:alarmMode': 'ON', 'subsecurity:bypassedDevices': ['DRIV:dev:w1'],
          } }
        : undefined);
      await client.connect();
      assert.deepEqual(await client.getAlarmState(), { securityMode: 'ARMED', alarmMode: 'ON', bypassedDevices: ['DRIV:dev:w1'] });
    });

    it('throws when the alarm state comes back as an error, rather than reading it as disarmed', async () => {
      // As Arcus refuses an API key without subsecurity:r:*
      const { client } = await connect((req) => req.messageType === 'base:GetAttributes'
        ? { messageType: 'Error', attributes: { code: 'error.unauthorized', message: 'Unauthorized' } }
        : undefined);
      await client.connect();
      await assert.rejects(client.getAlarmState(), ArcusErrorReply);
    });

    it('throws when the reply has no alarm state', async () => {
      const { client } = await connect(() => undefined);
      await client.connect();
      await assert.rejects(client.getAlarmState(), /no alarm state/);
    });

    it("doesn't pass on an alarm event whose state it couldn't read", async () => {
      let fail = false;
      const { server, client } = await connect((req) => {
        if (req.messageType !== 'base:GetAttributes') return undefined;
        return fail
          ? { messageType: 'Error', attributes: { code: 'error.unauthorized' } }
          : { messageType: 'base:GetAttributesResponse', attributes: { 'subsecurity:alarmState': 'ARMED', 'subsecurity:alarmMode': 'ON' } };
      });
      const states: string[] = [];
      client.onAlarmEvent((state) => states.push(state.securityMode));
      await client.connect();

      server.sendEvent('SERV:subsecurity:place-1', 'base:ValueChange', { 'subsecurity:alarmState': 'ARMED' });
      await until(() => states.length === 1, 2000, 'alarm event');
      fail = true;
      server.sendEvent('SERV:subsecurity:place-1', 'base:ValueChange', { 'subsecurity:lastArmedTime': 1 });
      await until(() => server.requests.filter(r => r.messageType === 'base:GetAttributes').length === 2, 2000, 'second read');
      await new Promise(r => setTimeout(r, 50));
      assert.deepEqual(states, ['ARMED']);
    });
  });

  describe('hub', () => {
    it('throws when the hub comes back as an error, rather than reporting no hub', async () => {
      const { client } = await connect((req) => req.messageType === 'place:GetHub'
        ? { messageType: 'Error', attributes: { code: 'error.unauthorized' } }
        : undefined);
      await client.connect();
      await assert.rejects(client.getHub(), ArcusErrorReply);
    });

    it('reports no hub for a place without one', async () => {
      // The platform sends an empty hub, not a missing one
      const { client } = await connect((req) => req.messageType === 'place:GetHub'
        ? { messageType: 'place:GetHubResponse', attributes: { hub: {} } }
        : undefined);
      await client.connect();
      assert.equal(await client.getHub(), null);
    });
  });
});

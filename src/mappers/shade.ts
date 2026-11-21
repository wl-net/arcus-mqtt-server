import type { ArcusDevice, ArcusAttributes, ArcusMethodCall } from '../arcus/types.js';
import { Shade } from '../arcus/capabilities.js';
import type { Config } from '../config.js';
import type { HADiscoveryConfig } from '../ha/discovery.js';
import { buildDeviceInfo, buildAvailability, positionTemplate } from '../ha/discovery.js';
import { discoveryTopic, stateTopic, commandTopic, deviceId } from '../ha/topics.js';
import type { Mapper } from './index.js';

/**
 * Maps Arcus shade → HA cover (device_class: shade) with position.
 * shade:level is 0 (closed) to 100 (open). Open/close are sent as level changes,
 * since commands go out as attribute sets.
 *
 * shade:movement says which way a move Arcus sent is going; level keeps its old
 * value until the move ends. With a state topic, HA stops deriving open/closed
 * from the position, so the state names open or closed itself whenever the shade
 * isn't moving, rather than relying on HA's "stopped".
 *
 * Drivers that report movement also take shade:Stop, so only those shades get
 * a stop button.
 */
export const shadeMapper: Mapper = {
  matches(device: ArcusDevice): boolean {
    return device.caps.has(Shade.NAMESPACE);
  },

  buildDiscovery(config: Config, device: ArcusDevice): HADiscoveryConfig[] {
    const id = deviceId(device.address);
    const objectId = `${id}_shade`;

    return [
      {
        topic: discoveryTopic(config, 'cover', objectId),
        payload: {
          name: null,
          unique_id: objectId,
          device_class: 'shade',
          command_topic: commandTopic(config, device.address, 'shade'),
          payload_open: 'OPEN',
          payload_close: 'CLOSE',
          payload_stop: canStop(device) ? 'STOP' : null,
          state_topic: stateTopic(config, device.address),
          value_template: '{{ value_json.shade_state }}',
          position_topic: stateTopic(config, device.address),
          position_template: positionTemplate('shade_position'),
          set_position_topic: commandTopic(config, device.address, 'shade_position'),
          device: buildDeviceInfo(config, device),
          ...buildAvailability(config, device),
        },
      },
    ];
  },

  buildState(_config: Config, device: ArcusDevice): Record<string, unknown> {
    const level = device.attributes[Shade.ATTR_LEVEL];
    return {
      shade_position: typeof level === 'number' ? level : null,
      shade_state: shadeState(device.attributes[Shade.ATTR_MOVEMENT], level),
    };
  },

  handleCommand(
    _config: Config,
    _device: ArcusDevice,
    entity: string,
    payload: string,
  ): ArcusAttributes | null {
    if (entity === 'shade') {
      const cmd = payload.toUpperCase();
      if (cmd === 'OPEN') return { [Shade.ATTR_LEVEL]: 100 };
      if (cmd === 'CLOSE') return { [Shade.ATTR_LEVEL]: 0 };
      return null;
    }
    if (entity === 'shade_position') {
      const position = Number(payload);
      if (!Number.isFinite(position)) return null;
      return { [Shade.ATTR_LEVEL]: Math.round(Math.min(100, Math.max(0, position))) };
    }
    return null;
  },

  handleMethodCommand(
    _config: Config,
    device: ArcusDevice,
    entity: string,
    payload: string,
  ): ArcusMethodCall | null {
    if (entity !== 'shade' || payload.toUpperCase() !== 'STOP' || !canStop(device)) return null;
    return { method: Shade.CMD_STOP, args: {} };
  },
};

function canStop(device: ArcusDevice): boolean {
  return Shade.ATTR_MOVEMENT in device.attributes;
}

/** HA cover state: opening/closing while moving, else open/closed from the level, null if unknown. */
function shadeState(movement: unknown, level: unknown): string | null {
  if (movement === Shade.MOVEMENT_OPENING) return 'opening';
  if (movement === Shade.MOVEMENT_CLOSING) return 'closing';
  if (typeof level !== 'number') return null;
  return level === 0 ? 'closed' : 'open';
}

export function createHandlers({ mijia }) {
  return {
    mijia_homes_list: () => mijia.homes(),
    mijia_devices_list: () => mijia.devices(),
    mijia_device_status: ({ deviceId }) => mijia.deviceStatus(deviceId),
    mijia_device_control: ({ deviceId, property, value }) => mijia.control(deviceId, property, value),
  };
}

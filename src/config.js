import fs from 'node:fs';
import path from 'node:path';

const CONFIG_PATH = path.resolve(process.cwd(), 'config.json');

export function loadConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `File config tidak ditemukan di ${configPath}. Salin config.example.json menjadi config.json terlebih dahulu.`
    );
  }

  const raw = fs.readFileSync(configPath, 'utf-8');
  const config = JSON.parse(raw);

  if (!['TEST', 'PROD'].includes(config.mode)) {
    throw new Error(`config.mode harus "TEST" atau "PROD", dapat: ${config.mode}`);
  }

  if (!Array.isArray(config.team) || config.team.length === 0) {
    throw new Error('config.team harus berisi minimal 1 anggota.');
  }

  if (!config.groups?.[config.mode]) {
    throw new Error(`config.groups.${config.mode} belum diisi.`);
  }

  return config;
}

export function getActiveGroupConfig(config) {
  return config.groups[config.mode];
}

export function getActiveSenderConfig(config) {
  return config.allowedTriggerSenders?.[config.mode] ?? {
    jids: [],
    nameIncludes: [],
    allowAnySenderInTest: false,
  };
}

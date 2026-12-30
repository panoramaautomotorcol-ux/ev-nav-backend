
const fs = require('fs');

// ===== OCM mapping helpers =====
function codeFromOcm(c) {
  const title = String(c?.ConnectionType?.Title || '').toLowerCase();
  const id = c?.ConnectionTypeID;
  if (title.includes('combo') || title.includes('ccs')) {
    if (title.includes('type 1') || title.includes('j1772') || String(id) === '33') return 'ccs1';
    if (title.includes('type 2') || title.includes('mennekes') || String(id) === '32') return 'ccs2';
    return 'ccs';
  }
  if (title.includes('chademo')) return 'chademo';
  if (title.includes('gb/t') || title.includes('gbt') || title.includes('gb-t')) return 'gbt';
  if (title.includes('type 2') || title.includes('mennekes')) return 'type2';
  if (title.includes('type 1') || title.includes('j1772')) return 'type1';
  const curr = String(c?.CurrentType?.Title || '').toUpperCase();
  return curr.includes('DC') ? 'dc_unknown' : 'ac_unknown';
}

function mapOcmPoiToOurFormat(p) {
  const ai = p?.AddressInfo || {};
  const connections = Array.isArray(p?.Connections) ? p.Connections : [];
  const conns = connections.map(c => {
    const currTitle = String(c?.CurrentType?.Title || '').toUpperCase();
    return {
      code: codeFromOcm(c),
      type: c?.ConnectionType?.Title || '',
      power_kw: typeof c?.PowerKW === 'number' ? c.PowerKW : null,
      current: currTitle.includes('DC') ? 'DC' : 'AC',
      quantity: typeof c?.Quantity === 'number' ? c.Quantity : 1
    };
  });

  return {
    id: p?.ID ? `ocm:${p.ID}` : undefined,
    name: ai?.Title || '',
    address: [ai?.AddressLine1, ai?.Town, ai?.StateOrProvince].filter(Boolean).join(', '),
    lat: ai?.Latitude,
    lon: ai?.Longitude,
    provider: 'ocm',
    connectors: conns
  };
}

// server.cjs
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env'), override: true });

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');
const axios = require('axios');
const nodemailer = require('nodemailer');

// ===== EMAIL CONFIG =====
const _mailTransporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

async function sendReportEmail({ siteId, siteName, status, queueVehicles, details, userIP, lat, lon }) {
  const statusLabels = {
    disponible: '✅ Disponible',
    ocupado: '🔴 Ocupado',
    cola: '🟡 Cola de espera',
    fuera_servicio: '⚫ Fuera de servicio',
    desconocido: '❓ Desconocido',
  };
  const fecha = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
  const html = `
    <h2>⚡ Nuevo reporte de cargador — WATTGO EV</h2>
    <table style="border-collapse:collapse;font-family:sans-serif">
      <tr><td style="padding:6px 12px;font-weight:bold">Estación</td><td style="padding:6px 12px">${siteName || siteId}</td></tr>
      <tr><td style="padding:6px 12px;font-weight:bold">ID</td><td style="padding:6px 12px">${siteId}</td></tr>
      ${(lat && lon) ? `<tr><td style="padding:6px 12px;font-weight:bold">📍 Ubicación</td><td style="padding:6px 12px"><a href="https://maps.google.com/?q=${lat},${lon}" target="_blank">Ver en Google Maps (${Number(lat).toFixed(5)}, ${Number(lon).toFixed(5)})</a></td></tr>` : ''}
      <tr><td style="padding:6px 12px;font-weight:bold">Estado</td><td style="padding:6px 12px">${statusLabels[status] || status}</td></tr>
      ${queueVehicles ? `<tr><td style="padding:6px 12px;font-weight:bold">Vehículos en cola</td><td style="padding:6px 12px">${queueVehicles}</td></tr>` : ''}
      ${details ? `<tr><td style="padding:6px 12px;font-weight:bold">Detalles</td><td style="padding:6px 12px">${details}</td></tr>` : ''}
      <tr><td style="padding:6px 12px;font-weight:bold">Fecha</td><td style="padding:6px 12px">${fecha}</td></tr>
      <tr><td style="padding:6px 12px;font-weight:bold">IP usuario</td><td style="padding:6px 12px">${userIP}</td></tr>
    </table>
  `;
  try {
    await _mailTransporter.sendMail({
      from: `"WATTGO EV" <${process.env.GMAIL_USER}>`,
      to: 'notificacion.wattgo.ev@gmail.com',
      subject: `[WATTGO EV] Reporte: ${siteName || siteId} → ${statusLabels[status] || status}`,
      html,
    });
    console.log(`[EMAIL] ✅ Reporte enviado: ${siteId} → ${status}`);
  } catch (err) {
    console.error('[EMAIL] ❌ Error enviando reporte:', err.message);
  }
}

// ==================== CALIBRACIÓN COLABORATIVA ====================
// Persistencia en archivo JSON para sobrevivir reinicios de Render.com
// Disco persistente de Render (/var/data) si existe; si no, carpeta local (dev)
const CALIBRATION_FILE = require('fs').existsSync('/var/data')
  ? '/var/data/calibration_data.json'
  : './calibration_data.json';

function loadCalibrationReports() {
  try {
    if (fs.existsSync(CALIBRATION_FILE)) {
      const raw = fs.readFileSync(CALIBRATION_FILE, 'utf-8');
      const data = JSON.parse(raw);
      console.log(`[CALIBRATION] ✅ Cargados ${data.length} reportes desde disco`);
      return data;
    }
  } catch (e) {
    console.error('[CALIBRATION] ⚠️ Error al cargar archivo:', e.message);
  }
  return [];
}

function saveCalibrationReports(reports) {
  try {
    fs.writeFileSync(CALIBRATION_FILE, JSON.stringify(reports, null, 2), 'utf-8');
  } catch (e) {
    console.error('[CALIBRATION] ⚠️ Error al guardar archivo:', e.message);
  }
}

const calibrationReports = loadCalibrationReports();

// ==================== CLIMA - OpenWeatherMap ====================
const OPENWEATHER_API_KEY = process.env.OPENWEATHER_API_KEY || '5da3b8b266eb0b869abcdcfb730f1f75';

// Cache de clima (5 min TTL) — para no repetir consultas en la misma ruta
const weatherCache = new Map();
const WEATHER_CACHE_TTL = 5 * 60 * 1000; // 5 minutos

/**
 * Obtiene clima actual para unas coordenadas
 * Retorna: { temp_c, feels_like_c, humidity, wind_speed_ms, rain_mm, condition, description }
 */
async function getWeatherAt(lat, lon) {
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = weatherCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp) < WEATHER_CACHE_TTL) {
    return cached.data;
  }

  try {
    const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lon}&appid=${OPENWEATHER_API_KEY}&units=metric&lang=es`;
    const r = await axios.get(url, { timeout: 5000 });
    const d = r.data;
    
    const weather = {
      temp_c: d.main?.temp ?? 20,
      feels_like_c: d.main?.feels_like ?? 20,
      humidity: d.main?.humidity ?? 50,
      wind_speed_ms: d.wind?.speed ?? 0,
      rain_mm: d.rain?.['1h'] ?? d.rain?.['3h'] ?? 0,
      condition: d.weather?.[0]?.main ?? 'Clear', // Rain, Clouds, Clear, etc.
      description: d.weather?.[0]?.description ?? '',
      icon: d.weather?.[0]?.icon ?? '01d',
    };

    weatherCache.set(cacheKey, { data: weather, timestamp: Date.now() });
    return weather;
  } catch (err) {
    console.error('[WEATHER] ❌ Error OpenWeatherMap:', err.message);
    return null; // Si falla, no ajustar consumo
  }
}

/**
 * Calcula el factor de ajuste de consumo por clima
 * Retorna un multiplicador (1.0 = sin cambio, 1.15 = +15% consumo)
 * 
 * Factores:
 * - Temperatura: A/C consume energía. Óptimo 20-25°C
 * - Lluvia: Mayor resistencia al rodaje +5-10%
 * - Viento fuerte: +3-8%
 * - Humidity + calor: A/C trabaja más duro
 */
function calculateWeatherFactor(weather, skipTemp = false) {
  if (!weather) return { factor: 1.0, details: 'Sin datos de clima' };

  let factor = 1.0;
  const reasons = [];

  // 🌡️ Temperatura (factor más importante)
  const temp = weather.temp_c;
  if (skipTemp) {
    // premium: el A/C se calcula aparte por tiempo de viaje
  } else if (temp < 5) {
    factor *= 1.20; // Muy frío: calefacción + batería menos eficiente
    reasons.push(`Frío extremo ${temp}°C (+20%)`);
  } else if (temp < 15) {
    factor *= 1.10; // Fresco: algo de calefacción
    reasons.push(`Fresco ${temp}°C (+10%)`);
  } else if (temp > 35) {
    factor *= 1.15; // Muy caliente: A/C a máxima
    reasons.push(`Calor extremo ${temp}°C (+15%)`);
  } else if (temp > 30) {
    factor *= 1.08; // Caliente: A/C
    reasons.push(`Caluroso ${temp}°C (+8%)`);
  }
  // 20-30°C = óptimo, no se ajusta

  // 🌧️ Lluvia
  if (weather.rain_mm > 5) {
    factor *= 1.10; // Lluvia fuerte
    reasons.push(`Lluvia fuerte ${weather.rain_mm}mm (+10%)`);
  } else if (weather.rain_mm > 0 || weather.condition === 'Rain' || weather.condition === 'Drizzle') {
    factor *= 1.05; // Lluvia ligera
    reasons.push(`Lluvia ligera (+5%)`);
  }

  // 💨 Viento
  if (weather.wind_speed_ms > 10) {
    factor *= 1.08; // Viento fuerte
    reasons.push(`Viento fuerte ${weather.wind_speed_ms.toFixed(0)}m/s (+8%)`);
  } else if (weather.wind_speed_ms > 6) {
    factor *= 1.04;
    reasons.push(`Viento moderado (+4%)`);
  }

  return {
    factor: Math.round(factor * 1000) / 1000, // 3 decimales
    details: reasons.length > 0 ? reasons.join(', ') : 'Clima óptimo',
    raw: weather
  };
}

// ==================== PERFILES DE VEHÍCULOS ====================
const VEHICLE_PROFILES = {
  'hyundai_kona_48': { batteryKwh: 48.6, consumptionRate: 0.27 },
  'jeep_avenger_54': { batteryKwh: 54.0, consumptionRate: 0.25 },
  'peugeot_e2008_54': { batteryKwh: 54.0, consumptionRate: 0.25 },
  'deepal_s05_e_max_56': { batteryKwh: 56.0, consumptionRate: 0.22 },
  'deepal_s07_79': { batteryKwh: 79.4, consumptionRate: 0.18 },
  'gwm_ora_03_gt_63': { batteryKwh: 63.2, consumptionRate: 0.24, uphillRF: 0.88 },
  'gwm_ora_03_47': { batteryKwh: 47.8, consumptionRate: 0.32 },
  'mini_contryman_se_64': { batteryKwh: 64.6, consumptionRate: 0.23 },
  'mini_cooper_classic_36': { batteryKwh: 36.6, consumptionRate: 0.33 },
  'chery_eq7_65': { batteryKwh: 65.5, consumptionRate: 0.2 },
  'chery_icar_03_all_road_69': { batteryKwh: 69.77, consumptionRate: 0.24 },
  'chery_icar_03_2wd_65': { batteryKwh: 65.7, consumptionRate: 0.24 },
  'chery_icar_v23_2wd_60': { batteryKwh: 59.9, consumptionRate: 0.32 }, // CLTC x1.3
  'chery_icar_v23_4wd_82': { batteryKwh: 81.8, consumptionRate: 0.26 }, // CLTC x1.3
  'chevrolet_equinox_85': { batteryKwh: 85.0, consumptionRate: 0.15 },
  'chevrolet_spark_ev_41': { batteryKwh: 41.9, consumptionRate: 0.34 },
  'chevrolet_blazer_ev_85': { batteryKwh: 85.0, consumptionRate: 0.17 },
  'chevrolet_bolt_euv_65': { batteryKwh: 65.0, consumptionRate: 0.24 },
  'jac_e30x_41': { batteryKwh: 41.0, consumptionRate: 0.34 } /* WLTP 293 km */,
  'jac_e10x_31': { batteryKwh: 31.4, consumptionRate: 0.33 },
  'jac_e40x_55': { batteryKwh: 55.0, consumptionRate: 0.25 },
  'mg_marvel_4x4_72': { batteryKwh: 72.2, consumptionRate: 0.27 },
  'mg_marvel_4x2_72': { batteryKwh: 72.2, consumptionRate: 0.25 },
  'mg_cyberster_77': { batteryKwh: 77.0, consumptionRate: 0.23 },
  'mg_s5_49': { batteryKwh: 49.0, consumptionRate: 0.29 },
  'mg_zs_51': { batteryKwh: 51.0, consumptionRate: 0.31 },
  'mg_4_49': { batteryKwh: 49.0, consumptionRate: 0.3, weightKg: 1655 },
  'mg_4_64': { batteryKwh: 64.0, consumptionRate: 0.222, weightKg: 1664 },
  'bmw_i7_105': { batteryKwh: 105.7, consumptionRate: 0.18 },
  'bmw_i5_81': { batteryKwh: 81.2, consumptionRate: 0.2 },
  'bmw_i4_80': { batteryKwh: 80.7, consumptionRate: 0.17 },
  'bmw_ix2_66': { batteryKwh: 66.5, consumptionRate: 0.23 },
  'bmw_ix1_64': { batteryKwh: 64.7, consumptionRate: 0.23 },
  'jmev_gse_luxury_63': { batteryKwh: 63.0, consumptionRate: 0.2 },
  'jmev_gse_comfort_49': { batteryKwh: 49.0, consumptionRate: 0.25 },
  'jmev_3_plus_30': { batteryKwh: 30.24, consumptionRate: 0.31 },
  'jmev_3_31': { batteryKwh: 31.15, consumptionRate: 0.31 },
  'jmev_2_15': { batteryKwh: 15.86, consumptionRate: 0.5 },
  'audi_q6_tech_pro_100': { batteryKwh: 100.0, consumptionRate: 0.16 },
  'audi_q6_sportback_100': { batteryKwh: 100.0, consumptionRate: 0.19 },
  'audi_a6_100': { batteryKwh: 100.0, consumptionRate: 0.14 },
  'audi_q6_e_tron_45_100': { batteryKwh: 100.0, consumptionRate: 0.19 },
  'audi_q6_e_tron_s_line_100': { batteryKwh: 100.0, consumptionRate: 0.16 },
  'audi_q6_e_tron_55s_line_100': { batteryKwh: 100.0, consumptionRate: 0.16 },
  'gac_aion_es_55': { batteryKwh: 55.2, consumptionRate: 0.23 },
  'gac_aion_y_63': { batteryKwh: 63.2, consumptionRate: 0.2 },
  'gac_aion_v_600_75': { batteryKwh: 75.25, consumptionRate: 0.17 },
  'gac_aion_v_500_64': { batteryKwh: 64.5, consumptionRate: 0.2 },
  'gac_aion_ut_44': { batteryKwh: 44.0, consumptionRate: 0.25 },
  'gac_aion_ut_light_32': { batteryKwh: 32.24, consumptionRate: 0.43 }, // CLTC x1.3
  'gac_aion_ut_60': { batteryKwh: 60.0, consumptionRate: 0.2 },
  'gac_hypetec_ht_72': { batteryKwh: 72.7, consumptionRate: 0.19 },
  'kia_ev3_ligth_81': { batteryKwh: 81.4, consumptionRate: 0.17 },
  'kia_ev3_ligth_58': { batteryKwh: 58.3, consumptionRate: 0.23 },
  'kia_ev5_wind_88': { batteryKwh: 88.1, consumptionRate: 0.18 },
  'kia_ev5_light_64': { batteryKwh: 64.2, consumptionRate: 0.25 },
  'kia_ev6_84': { batteryKwh: 84.0, consumptionRate: 0.17 },
  'kia_ev9_99': { batteryKwh: 99.8, consumptionRate: 0.2 },
  'volvo_ec_40_ultra_78': { batteryKwh: 78.0, consumptionRate: 0.19 },
  'volvo_ex_90_plus_111': { batteryKwh: 111.0, consumptionRate: 0.17 },
  'volvo_ex_40_plus_69': { batteryKwh: 69.0, consumptionRate: 0.21 },
  'volvo_ex_30_ultra_69': { batteryKwh: 69.0, consumptionRate: 0.21 },
  'volvo_ex_30_plus_69': { batteryKwh: 69.0, consumptionRate: 0.21 },
  'volvo_ex_30_core_51': { batteryKwh: 51.0, consumptionRate: 0.29 },
  'zeekr_x_sport_51': { batteryKwh: 51.0, consumptionRate: 0.3 },
  'zeekr_1_flagship_100': { batteryKwh: 100.0, consumptionRate: 0.17 },
  'zeekr_7x_flagship_awd_100': { batteryKwh: 100.0, consumptionRate: 0.18 },
  'zeekr_7x_premium_rwd_100': { batteryKwh: 100.0, consumptionRate: 0.16 },
  'zeekr_7x_sport_75': { batteryKwh: 75.0, consumptionRate: 0.21 },
  'zeekr_1_sport_100': { batteryKwh: 100.0, consumptionRate: 0.16 },
  'byd_seagull_400_38': { batteryKwh: 38.0, consumptionRate: 0.25 },
  'byd_seagull_300_30': { batteryKwh: 30.0, consumptionRate: 0.33 },
  'byd_dolphin_44': { batteryKwh: 44.9, consumptionRate: 0.25 },
  'byd_yuan_up_45': { batteryKwh: 45.0, consumptionRate: 0.30 }, // WLTP 329 km
  'byd_yuan_plus_60': { batteryKwh: 60.48, consumptionRate: 0.21 },
  'byd_song_plus_71': { batteryKwh: 71.8, consumptionRate: 0.25 },
  'byd_sealion_7_82': { batteryKwh: 82.5, consumptionRate: 0.22 },
  'byd_tang_108': { batteryKwh: 108.8, consumptionRate: 0.19 },
  'geely_ex2_pro_39': { batteryKwh: 39.4, consumptionRate: 0.25 },
  'geely_ex2_max_39': { batteryKwh: 39.4, consumptionRate: 0.25 },
  'geely_ex5_pro_60': { batteryKwh: 60.22, consumptionRate: 0.23 },
  'geely_ex5_max_60': { batteryKwh: 60.22, consumptionRate: 0.24 },
  'geely_ex5_pro_50': { batteryKwh: 49.52, consumptionRate: 0.32 }, // CLTC x1.3
  'changan_nevo_q05_emax_52': { batteryKwh: 51.9, consumptionRate: 0.29 }, // CLTC x1.3
  'changan_nevo_q05_emax_ultra_52': { batteryKwh: 51.9, consumptionRate: 0.29 }, // CLTC x1.3
  'seres_5_80': { batteryKwh: 80, consumptionRate: 0.27 }, // CLTC x1.3
  'tesla_model_3_rwd_60': { batteryKwh: 60.0, consumptionRate: 0.19 },
  'tesla_model_3_long_range_75': { batteryKwh: 75.0, consumptionRate: 0.15 },
  'tesla_model_3_performance_75': { batteryKwh: 75.0, consumptionRate: 0.18 },
  'tesla_model_y_rwd_60': { batteryKwh: 60.0, consumptionRate: 0.21 },
  'tesla_model_y_long_range_75': { batteryKwh: 75.0, consumptionRate: 0.17 },
  'renault_kwid_26': { batteryKwh: 26.8, consumptionRate: 0.34 },
  'renault_megane_60': { batteryKwh: 60.0, consumptionRate: 0.22 },
  'smart_3_pro_49': { batteryKwh: 49.0, consumptionRate: 0.31 },
  'smart_3_pro_66': { batteryKwh: 66.0, consumptionRate: 0.23 },
  'smart_3_brabus_66': { batteryKwh: 66.0, consumptionRate: 0.24 },
  'smart_1_pure_49': { batteryKwh: 49.0, consumptionRate: 0.32 },
  'smart_1_pro_66': { batteryKwh: 66.0, consumptionRate: 0.24 },
  'smart_1_brabus_66': { batteryKwh: 66.0, consumptionRate: 0.25 },
  'voyah_courage_80': { batteryKwh: 80.0, consumptionRate: 0.16 },
  // 🆕 Sincronizados desde la app (antes caian al generico)
  'chery_e5_51': { batteryKwh: 50.6, consumptionRate: 0.24 },
  'mini_aceman_e_39': { batteryKwh: 39.0, consumptionRate: 0.35 },
  'mini_jcw_aceman_e_49': { batteryKwh: 49.0, consumptionRate: 0.3 },
  'dongfeng_box_e2_44': { batteryKwh: 44.0, consumptionRate: 0.35 },
  'dongfeng_box_e3_44': { batteryKwh: 44.0, consumptionRate: 0.35 },
  'dongfeng_vigo_e2_44': { batteryKwh: 44.94, consumptionRate: 0.3 },
  'dongfeng_vigo_e2_plus_51': { batteryKwh: 51.87, consumptionRate: 0.26 },
  'mg_4_urban_comfort_43': { batteryKwh: 43.0, consumptionRate: 0.33 },
  'mg_4_urban_deluxe_43': { batteryKwh: 43.0, consumptionRate: 0.33 },
  'bmw_ix_94': { batteryKwh: 94.8, consumptionRate: 0.18 },
  'byd_dolphin_nuevo_45': { batteryKwh: 45.12, consumptionRate: 0.27 },
  'bestune_xiaoma_13': { batteryKwh: 13.9, consumptionRate: 0.63 },
  'bestune_nat_54': { batteryKwh: 54.0, consumptionRate: 0.25 },
  'bestune_joy_03_49': { batteryKwh: 49.0, consumptionRate: 0.24 },
  'nissan_leaf_40': { batteryKwh: 40.0, consumptionRate: 0.18 },
  'subaru_trailseeker_75': { batteryKwh: 74.7, consumptionRate: 0.19 },
  'chevrolet_captiva_60': { batteryKwh: 60.0, consumptionRate: 0.24 },
  'renault_zoe_41': { batteryKwh: 41.0, consumptionRate: 0.33 },
  'auteco_friday_49': { batteryKwh: 49.27, consumptionRate: 0.24 },
  'mercedes_eqa_250_70': { batteryKwh: 70.0, consumptionRate: 0.2 },
  'mercedes_eqb_250_70': { batteryKwh: 70.0, consumptionRate: 0.21 },
  'mercedes_g580_eq_116': { batteryKwh: 116.0, consumptionRate: 0.22 },
    'bmw_ix3_108': { batteryKwh: 108.7, consumptionRate: 0.14 },
  'kia_ev2_42': { batteryKwh: 42.2, consumptionRate: 0.32 },
  'zeekr_x_premium_69': { batteryKwh: 69.0, consumptionRate: 0.23 },
  'zeekr_x_flagship_66': { batteryKwh: 66.0, consumptionRate: 0.25 },
  'zeekr_001_flagship_94': { batteryKwh: 94.0, consumptionRate: 0.17 },
  'byd_yuan_pro_50': { batteryKwh: 50.0, consumptionRate: 0.31 },
  'opel_crossland_44': { batteryKwh: 44.2, consumptionRate: 0.33 },
  'baic_eu5_48': { batteryKwh: 48.3, consumptionRate: 0.32 },
  'byd_tang_82': { batteryKwh: 82.0, consumptionRate: 0.24 },
  'dongfeng_friday_49': { batteryKwh: 49.27, consumptionRate: 0.31 },
  'mercedes_eqe_350': { batteryKwh: 96.1, consumptionRate: 0.17 },
  'xpeng_g6_air': { batteryKwh: 68.02, consumptionRate: 0.22 }, // WLTP 455 km
  'xpeng_g6_pro': { batteryKwh: 80.23, consumptionRate: 0.19 }, // WLTP 520 km
  'xpeng_g9': { batteryKwh: 94.6, consumptionRate: 0.18 },
  'gwm_ora5': { batteryKwh: 58.33, consumptionRate: 0.17 },
  'dayun_yuehu_es3_33': { batteryKwh: 33.0, consumptionRate: 0.42 },
  'deepal_s05_ultra_69': { batteryKwh: 68.8, consumptionRate: 0.19 }, // WLTP 520 km
  'generic': { batteryKwh: 60, consumptionRate: 0.28 },
};


function getVehicleProfile(vehicleId) {
  return VEHICLE_PROFILES[vehicleId] || VEHICLE_PROFILES['generic'];
}

const os = require('os');
const flex = require('@here/flexpolyline');
// fs ya importado al inicio

const app = express();

// Crear servidor HTTP
const httpServer = http.createServer(app);

// Configurar Socket.io con CORS
const io = new Server(httpServer, {
  cors: {
    origin: '*', // Permitir todas las conexiones (ajusta en producción)
    methods: ['GET', 'POST']
  }
});

app.use(cors());
app.use(express.json({ limit: '10mb' }));
// ===== MEDICIÓN DE USO POR DISPOSITIVO =====
// Cuenta peticiones por día y por dispositivo (header X-Device-Id, anónimo)
// para saber si el gasto de Google lo concentran pocos usuarios o se reparte.
const USAGE_FILE = require('fs').existsSync('/var/data')
  ? '/var/data/usage_stats.json'
  : './usage_stats.json';

let usageStats = {};
try {
  if (fs.existsSync(USAGE_FILE)) usageStats = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8'));
} catch (e) { console.error('[USAGE] ⚠️ Error al cargar:', e.message); }

let usageDirty = 0;
function saveUsage() {
  try { fs.writeFileSync(USAGE_FILE, JSON.stringify(usageStats), 'utf-8'); usageDirty = 0; }
  catch (e) { console.error('[USAGE] ⚠️ Error al guardar:', e.message); }
}

app.use((req, res, next) => {
  const dev = req.get('X-Device-Id');
  if (dev) {
    let kind = null;
    if (req.path === '/route') kind = req.query.recalc === '1' ? 'recalc' : (req.query.lite === '1' || req.query.lite === 'true') ? 'lite' : 'route';
    else if (req.path === '/route-alternatives') kind = 'alt';
    else if (req.path.startsWith('/places')) kind = 'search';
    if (kind) {
      const day = new Date().toISOString().slice(0, 10);
      usageStats[day] = usageStats[day] || {};
      const d = usageStats[day][dev] = usageStats[day][dev] || { route: 0, lite: 0, alt: 0, search: 0 };
      d[kind] = (d[kind] || 0) + 1;
      // Destinos únicos: el app a veces pide alternativas dos veces para el mismo destino
      if (kind === 'alt') {
        const destQ = req.query.destination || req.query.dest || req.query.to;
        if (destQ) {
          const dest = String(destQ).split(',').map(n => Number(n).toFixed(3)).join(',');
          d.dests = d.dests || [];
          if (!d.dests.includes(dest)) d.dests.push(dest);
        }
      }
      if (++usageDirty >= 20) saveUsage();
    }
  }
  next();
});
// Resumen de uso: /api/usage-stats?days=7
// "alt" ≈ rutas iniciadas por el usuario (una por destino elegido).
// "route" y "lite" incluyen llamadas internas (segmentos, verificaciones).
app.get('/api/usage-stats', (req, res) => {
  const days = Math.min(parseInt(req.query.days) || 7, 60);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const perDev = {};
  let deviceDays = 0, overLimitDays = 0, callsTotal = 0, callsOverLimit = 0;

  for (const [day, devs] of Object.entries(usageStats)) {
    if (day < cutoff) continue;
    for (const [dev, c] of Object.entries(devs)) {
      const calls = c.route + c.lite + c.alt + c.search + (c.recalc || 0);
      deviceDays++;
      callsTotal += calls;
      const destinos = (c.dests || []).length || c.alt;
      if (destinos > 2) { overLimitDays++; callsOverLimit += calls; }
      const p = perDev[dev] = perDev[dev] || { route: 0, recalc: 0, lite: 0, alt: 0, search: 0, days: 0 };
      p.route += c.route; p.lite += c.lite; p.alt += c.alt; p.search += c.search; p.recalc += (c.recalc || 0); p.days++;
    }
  }

  const list = Object.entries(perDev)
    .map(([dev, p]) => ({ dev: dev.slice(0, 6), ...p, total: p.route + p.recalc + p.lite + p.alt + p.search }))
    .sort((a, b) => b.total - a.total);
  const topN = Math.max(1, Math.ceil(list.length * 0.1));
  const topCalls = list.slice(0, topN).reduce((s, x) => s + x.total, 0);
  const pct = (a, b) => b ? (a / b * 100).toFixed(1) + '%' : '0%';

  res.json({
    days,
    devices: list.length,
    device_days: deviceDays,
    total_calls: callsTotal,
    top_10pct_devices_share: pct(topCalls, callsTotal),
    limit_2_routes_per_day: {
      device_days_over_limit: overLimitDays,
      pct_device_days_over_limit: pct(overLimitDays, deviceDays),
      pct_calls_in_those_days: pct(callsOverLimit, callsTotal),
    },
    top_devices: list.slice(0, 15),
  });
});

// Manejar conexiones de WebSocket
io.on('connection', (socket) => {
  console.log(`[WS] Cliente conectado: ${socket.id}`);
  
  socket.on('disconnect', () => {
    console.log(`[WS] Cliente desconectado: ${socket.id}`);
  });
});

// 💰 Cache persistente en disco: las coordenadas de un lugar no cambian.
// Sobrevive reinicios de Render, que antes vaciaban el cache y obligaban a repagar.
const SEARCH_FILE = require('fs').existsSync('/var/data')
  ? '/var/data/search_cache.json'
  : './search_cache.json';

function loadSearchCache() {
  try {
    if (fs.existsSync(SEARCH_FILE)) {
      const data = JSON.parse(fs.readFileSync(SEARCH_FILE, 'utf-8'));
      console.log(`[SEARCH-CACHE] ✅ Cargadas ${Object.keys(data).length} búsquedas desde disco`);
      return new Map(Object.entries(data));
    }
  } catch (e) {
    console.error('[SEARCH-CACHE] ⚠️ Error al cargar archivo:', e.message);
  }
  return new Map();
}

// Claves de cache de busqueda: texto normalizado y ubicacion a ~11 km
function sKey(q) { return String(q || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim(); }
function sLoc(at) { const [a, b] = String(at || '').split(',').map(Number); return (Number.isFinite(a) && Number.isFinite(b)) ? a.toFixed(1) + ',' + b.toFixed(1) : 'no-loc'; }
const searchCache = loadSearchCache();
const SEARCH_CACHE_TTL = 30 * 24 * 60 * 60 * 1000; // 30 días
let searchDirty = 0;

function saveSearchCache() {
  try {
    fs.writeFileSync(SEARCH_FILE, JSON.stringify(Object.fromEntries(searchCache)), 'utf-8');
    searchDirty = 0;
  } catch (e) {
    console.error('[SEARCH-CACHE] ⚠️ Error al guardar archivo:', e.message);
  }
}

function markSearchDirty() {
  if (++searchDirty >= 20) saveSearchCache();
}

// Limpiar caché cada hora (por edad y por tamaño)
setInterval(() => {
  const now = Date.now();
  let cleaned = 0;
  for (const [key, value] of searchCache.entries()) {
    if (now - value.timestamp > SEARCH_CACHE_TTL) {
      searchCache.delete(key);
      cleaned++;
    }
  }

  // 💰 Tope de tamaño: cada entrada guarda hasta 10 resultados completos,
  // así que el archivo crece rápido. Si pasa el tope, salen los más viejos.
  const MAX_SEARCH_ENTRIES = 5000;
  if (searchCache.size > MAX_SEARCH_ENTRIES) {
    let toDrop = searchCache.size - 4000;
    for (const key of searchCache.keys()) {
      if (toDrop-- <= 0) break;
      searchCache.delete(key);
      cleaned++;
    }
    console.log(`[CACHE] Tope aplicado: ${searchCache.size} búsquedas`);
  }

  if (cleaned > 0) {
    console.log(`[CACHE] Limpiados ${cleaned} búsquedas. Caché actual: ${searchCache.size}`);
    saveSearchCache();
  }
}, 60 * 60 * 1000); // Cada hora

// ===== CACHÉ DE ELEVACIÓN =====
// 💰 Cache persistente en disco: la altimetría de una ruta NO cambia nunca.
const ELEV_FILE = require('fs').existsSync('/var/data')
  ? '/var/data/elevation_cache.json'
  : './elevation_cache.json';

function loadElevationCache() {
  try {
    if (fs.existsSync(ELEV_FILE)) {
      const data = JSON.parse(fs.readFileSync(ELEV_FILE, 'utf-8'));
      console.log(`[ELEV-CACHE] ✅ Cargados ${Object.keys(data).length} perfiles desde disco`);
      return new Map(Object.entries(data));
    }
  } catch (e) {
    console.error('[ELEV-CACHE] ⚠️ Error al cargar archivo:', e.message);
  }
  return new Map();
}

const elevationCache = loadElevationCache();
const ELEVATION_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 horas (ya no se usa)
let elevDirty = 0;

function saveElevationCache() {
  try {
    fs.writeFileSync(ELEV_FILE, JSON.stringify(Object.fromEntries(elevationCache)), 'utf-8');
    elevDirty = 0;
  } catch (e) {
    console.error('[ELEV-CACHE] ⚠️ Error al guardar archivo:', e.message);
  }
}

function markElevDirty() {
  if (++elevDirty >= 20) saveElevationCache();
}
// Cache PERMANENTE para reverse geocode (las direcciones de coordenadas NO cambian)
// 💰 Cache persistente en disco: la dirección de una coordenada NO cambia nunca.
// Sobrevive reinicios de Render, que antes vaciaban el cache y obligaban a repagar.
const REVGEO_FILE = require('fs').existsSync('/var/data')
  ? '/var/data/revgeo_cache.json'
  : './revgeo_cache.json';

function loadRevGeoCache() {
  try {
    if (fs.existsSync(REVGEO_FILE)) {
      const data = JSON.parse(fs.readFileSync(REVGEO_FILE, 'utf-8'));
      console.log(`[REVGEO] ✅ Cargadas ${Object.keys(data).length} coordenadas desde disco`);
      return new Map(Object.entries(data));
    }
  } catch (e) {
    console.error('[REVGEO] ⚠️ Error al cargar archivo:', e.message);
  }
  return new Map();
}

const reverseGeocodeCache = loadRevGeoCache();
let revGeoDirty = 0;

function saveRevGeoCache() {
  try {
    fs.writeFileSync(REVGEO_FILE, JSON.stringify(Object.fromEntries(reverseGeocodeCache)), 'utf-8');
    revGeoDirty = 0;
  } catch (e) {
    console.error('[REVGEO] ⚠️ Error al guardar archivo:', e.message);
  }
}

// Volcar a disco cada 20 entradas nuevas (evita escribir en cada búsqueda)
function markRevGeoDirty() {
  if (++revGeoDirty >= 20) saveRevGeoCache();
}

// 💰 Sin limpieza por edad (la altimetría no caduca): solo tope de
// tamaño para cuidar la memoria — si crece mucho, salen los más viejos.
setInterval(() => {
  const MAX_ELEV_ENTRIES = 4000;
  if (elevationCache.size > MAX_ELEV_ENTRIES) {
    let toDrop = elevationCache.size - 3000;
    for (const key of elevationCache.keys()) {
      if (toDrop-- <= 0) break;
      elevationCache.delete(key);
    }
    console.log(`[CACHE-ELEVATION] Tope aplicado: ${elevationCache.size} perfiles`);
  }
}, 6 * 60 * 60 * 1000); // Cada 6 horas

// ===== MUNICIPIOS (DANE DIVIPOLA) =====
let municipiosData = [];
try {
  const munPath = path.join(__dirname, 'municipios_colombia.json');
  if (fs.existsSync(munPath)) {
    municipiosData = JSON.parse(fs.readFileSync(munPath, 'utf8'));
    console.log(`[MUNICIPIOS] ✅ Cargados ${municipiosData.length} municipios`);
  } else {
    console.log('[MUNICIPIOS] ⚠️  Archivo municipios_colombia.json no encontrado');
  }
} catch (error) {
  console.log('[MUNICIPIOS] ❌ Error cargando municipios:', error.message);
}

// ===== BASE DE DATOS DE PEAJES =====
// fs ya está declarado arriba
let peajesData = { peajes: [] };

try {
  const peajesPath = path.join(__dirname, 'peajes_colombia.json');
  if (fs.existsSync(peajesPath)) {
    peajesData = JSON.parse(fs.readFileSync(peajesPath, 'utf8'));
    console.log(`[PEAJES] ✅ Cargados ${peajesData.peajes.length} peajes`);
  } else {
    console.log('[PEAJES] ⚠️  Archivo peajes_colombia.json no encontrado');
  }
} catch (error) {
  console.log('[PEAJES] ❌ Error cargando peajes:', error.message);
}

/**
 * Calcula si un peaje está cerca de la ruta
 * @param {number} peajeLat - Latitud del peaje
 * @param {number} peajeLon - Longitud del peaje
 * @param {Array} routePoints - Puntos de la ruta [{lat, lon}]
 * @param {number} threshold - Distancia máxima en km (default 1km)
 * @returns {boolean}
 */
function isPeajeOnRoute(peajeLat, peajeLon, routePoints, threshold = 1.0) {
  for (const point of routePoints) {
    const distance = haversineDistance(peajeLat, peajeLon, point.lat, point.lon);
    if (distance <= threshold) {
      return true;
    }
  }
  return false;
}

/**
 * Calcula distancia haversine entre dos puntos
 */
function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Radio de la Tierra en km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c;
}

// ===== DENSIFICACIÓN DE RUTA (FIX 15) =====
// Interpolar puntos entre dos coordenadas
function interpolatePoints(p1, p2, numPoints = 3) {
  const result = [];
  for (let i = 1; i <= numPoints; i++) {
    const ratio = i / (numPoints + 1);
    result.push({
      lat: +(p1.lat + (p2.lat - p1.lat) * ratio).toFixed(6),
      lon: +(p1.lon + (p2.lon - p1.lon) * ratio).toFixed(6)
    });
  }
  return result;
}

// Densificar ruta agregando puntos intermedios
function densifyRoute(points, targetPointsPerKm = 40) {
  if (points.length < 2) return points;
  const densified = [points[0]];
  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    const R = 6371000;
    const dLat = (p2.lat - p1.lat) * Math.PI / 180;
    const dLon = (p2.lon - p1.lon) * Math.PI / 180;
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(p1.lat * Math.PI / 180) * Math.cos(p2.lat * Math.PI / 180) * Math.sin(dLon/2) * Math.sin(dLon/2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    const distMeters = R * c;
    const distKm = distMeters / 1000;
    const numToAdd = Math.floor(distKm * targetPointsPerKm);
    if (numToAdd > 0 && numToAdd < 50) {
      const interpolated = interpolatePoints(p1, p2, numToAdd);
      densified.push(...interpolated);
    }
    densified.push(p2);
  }
  return densified;
}
// ==================== GOOGLE MAPS INTEGRATION ====================

const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';

/**
 * Decodificar polyline de Google (formato diferente a HERE)
 */
function decodeGooglePolyline(encoded) {
  const poly = [];
  let index = 0, len = encoded.length;
  let lat = 0, lng = 0;

  while (index < len) {
    let b, shift = 0, result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlat = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlng = ((result & 1) ? ~(result >> 1) : (result >> 1));
    lng += dlng;

    poly.push({
      lat: (lat / 1e5),
      lon: (lng / 1e5)
    });
  }
  return poly;
}

/** Encode array of {lat, lon} into Google polyline string */
function encodeGooglePolyline(points) {
  let encoded = '';
  let prevLat = 0, prevLng = 0;
  for (const p of points) {
    const lat = Math.round((p.lat || 0) * 1e5);
    const lng = Math.round((p.lon || p.lng || 0) * 1e5);
    encoded += _encodeValue(lat - prevLat);
    encoded += _encodeValue(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return encoded;
}

function _encodeValue(val) {
  let v = val < 0 ? ~(val << 1) : (val << 1);
  let encoded = '';
  while (v >= 0x20) {
    encoded += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  encoded += String.fromCharCode(v + 63);
  return encoded;
}

/**
 * Calcular ruta usando Google Maps Directions API
 */
async function calculateRouteGoogle(origin, destination, waypoints = null, vehicleId = 'generic', waypointsStrict = false, noTraffic = false) {
  if (!GOOGLE_MAPS_API_KEY) {
    throw new Error('GOOGLE_MAPS_API_KEY no configurada');
  }

  console.log('[GOOGLE] 🗺️  Calculando ruta con Google Maps');
  console.log('[GOOGLE]   Origen:', origin);
  console.log('[GOOGLE]   Destino:', destination);
  console.log('[GOOGLE]   Waypoints:', waypoints || 'ninguno');

  const params = {
    origin: origin,
    destination: destination,
    alternatives: false,
    language: 'es',
    units: 'metric',
    key: GOOGLE_MAPS_API_KEY
  };
  // 💰 SKU: con departure_time la llamada factura como Directions
  // ADVANCED (US$10/1K, 5K gratis). Las verificaciones lite del planner
  // solo necesitan DISTANCIA (los km no cambian con el tráfico), así que
  // van sin tráfico → SKU básico (US$5/1K, 10K gratis). Las rutas que el
  // usuario VE siguen llevando tráfico en tiempo real intacto.
  // 💰 Google no devuelve duration_in_traffic cuando hay waypoints (todos los
  // ratios vuelven en 1.00), así que departure_time solo encarece el SKU sin
  // aportar dato. Los colores de tráfico usan umbrales de velocidad absolutos
  // y siguen funcionando igual.
  const hasWaypoints = !!waypoints && waypoints.length > 0;
  if (!noTraffic && !hasWaypoints) {
    params.departure_time = 'now';  // ✅ Tráfico en tiempo real
    params.traffic_model = 'best_guess'; // ✅ Mejor predicción
  } else {
    console.log('[GOOGLE] 💰 Sin tráfico (verificación lite → SKU Directions básico)');
  }

  // Agregar waypoints si existen
  if (waypoints) {
    const waypointsList = (waypointsStrict ? waypoints : capWaypoints(waypoints)).split('|');
    if (waypointsStrict) {
      // 🆕 Modo estricto: prefijo "via:" obliga a Google a pasar EXACTAMENTE por el punto
      params.waypoints = waypointsList.map(w => `via:${w}`).join('|');
      console.log('[GOOGLE] 📍 Waypoints ESTRICTOS (via:):', waypointsList.length);
    } else {
      params.waypoints = waypointsList.join('|');
      console.log('[GOOGLE] 📍 Waypoints agregados:', waypointsList.length);
    }
  }

  let response;
  try {
    response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
      params,
      timeout: 15000
    });
  } catch (error) {
    console.error('[GOOGLE] ❌ Error llamando a Google Maps:', error.message);
    throw error;
  }

  const data = response.data;

  if (data.status !== 'OK') {
    console.error('[GOOGLE] ❌ Google Maps error:', data.status, data.error_message);
    throw new Error(`Google Maps error: ${data.status}`);
  }

  const route = data.routes[0];
  const legs = route.legs; // Puede ser 1 (sin waypoints) o varios (con waypoints)

  console.log('[GOOGLE] ✅ Ruta recibida de Google Maps');
  console.log('[GOOGLE] 📊 Legs:', legs.length);

  // Decodificar polyline DETALLADA desde cada step de TODOS los legs
  let points = [];
  
  let usedStepPolylines = false;
  for (const leg of legs) {
    if (leg.steps && leg.steps.length > 0) {
      for (const step of leg.steps) {
        if (step.polyline && step.polyline.points) {
          const stepPoints = decodeGooglePolyline(step.polyline.points);
          if (stepPoints.length > 0) {
            if (points.length > 0 && stepPoints.length > 0) {
              const lastPt = points[points.length - 1];
              const firstPt = stepPoints[0];
              if (Math.abs(lastPt.lat - firstPt.lat) < 0.00001 && 
                  Math.abs(lastPt.lon - firstPt.lon) < 0.00001) {
                points.push(...stepPoints.slice(1));
              } else {
                points.push(...stepPoints);
              }
            } else {
              points.push(...stepPoints);
            }
          }
        }
      }
    }
  }
  usedStepPolylines = points.length > 10;
  
  // Fallback: usar overview_polyline si no se pudieron extraer de los steps
  if (!usedStepPolylines) {
    const polylineEncoded = route.overview_polyline.points;
    points = decodeGooglePolyline(polylineEncoded);
    console.log('[GOOGLE] ⚠️ Usando overview_polyline (fallback)');
  } else {
    console.log('[GOOGLE] ✅ Polyline construida desde steps (detallada)');
  }

  console.log('[GOOGLE] 📊 Puntos originales:', points.length);

  // Densificar ruta (40 metros entre puntos)
  points = densifyRoute(points, 40);
  console.log('[GOOGLE] 🔢 Puntos densificados:', points.length);

  // ============================================================
  // 🆕 Procesar steps con tráfico (de TODOS los legs)
  // Google NO da duration_in_traffic por step, solo por leg.
  // Solución: usar velocidad de flujo libre del step como referencia,
  // luego aplicar el ratio de tráfico del leg y comparar la DEGRADACIÓN.
  // Esto evita marcar como "tráfico" calles que son naturalmente lentas.
  // ============================================================
  const steps = [];
  let currentOffset = 0;

  for (const leg of legs) {
    // Calcular ratio de tráfico del leg completo
    const legFreeFlow = leg.duration.value; // segundos sin tráfico
    const legWithTraffic = leg.duration_in_traffic?.value || legFreeFlow;
    const trafficRatio = legFreeFlow > 0 ? legWithTraffic / legFreeFlow : 1.0;
    
    console.log(`[GOOGLE] 🚦 Leg traffic ratio: ${trafficRatio.toFixed(2)} (${Math.round(legFreeFlow/60)}min free → ${Math.round(legWithTraffic/60)}min traffic)`);

    for (const step of leg.steps) {
      const cleanText = step.html_instructions
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .trim();

      if (!cleanText) continue;

      const distanceMeters = step.distance.value;
      const durationSeconds = step.duration.value;
      // Aplicar ratio de tráfico del leg al step
      const durationTrafficSeconds = Math.round(durationSeconds * trafficRatio);

      const distanceKm = distanceMeters / 1000;
      
      // Velocidad de flujo libre (indica tipo de vía)
      const freeFlowHours = durationSeconds / 3600;
      const freeFlowSpeed = freeFlowHours > 0 ? distanceKm / freeFlowHours : 60;
      
      // Velocidad con tráfico
      const trafficHours = durationTrafficSeconds / 3600;
      const trafficSpeed = trafficHours > 0 ? distanceKm / trafficHours : freeFlowSpeed;

      // Clasificación por velocidad con tráfico aplicado
      // Solo si el step es largo (>100m) para ignorar mini-steps de giros
      let trafficLevel = 'free';
      
      if (distanceMeters > 100) {
        if (trafficSpeed < 10) {
          trafficLevel = 'heavy';     // 🔴 Parado/Muy lento
        } else if (trafficSpeed < 25) {
          trafficLevel = 'slow';      // 🔴 Lento  
        } else if (trafficSpeed < 45) {
          trafficLevel = 'moderate';   // 🟠 Tráfico moderado
        }
      }

      const startLat = step.start_location.lat;
      const startLng = step.start_location.lng;
      const endLat = step.end_location.lat;
      const endLng = step.end_location.lng;

      const fromIdx = findClosestPointIndex(points, startLat, startLng);
      const toIdx = findClosestPointIndex(points, endLat, endLng);

      steps.push({
        text: cleanText,
        offset: currentOffset,
        length_m: distanceMeters,
        distance: distanceMeters,
        duration: durationSeconds,
        duration_traffic: durationTrafficSeconds,
        speed_kmh: Math.round(trafficSpeed),
        free_flow_speed: Math.round(freeFlowSpeed),
        traffic_level: trafficLevel,
        fromIdx: fromIdx,
        toIdx: toIdx
      });

      currentOffset += distanceMeters;
    }
  }

  console.log('[GOOGLE] 📋 Steps generados:', steps.length);
  
  if (steps.length > 0) {
    console.log('[GOOGLE] 📍 Primera instrucción:', steps[0].text);
    console.log('[GOOGLE] 📍 Última instrucción:', steps[steps.length - 1].text);
  }

  // Duración y distancia total de TODOS los legs
  let totalDurationSeconds = 0;
  let totalDistanceMeters = 0;
  let hasTrafficData = false;
  let totalFreeFlowSeconds = 0;
  
  for (const leg of legs) {
    totalDistanceMeters += leg.distance.value;
    if (leg.duration_in_traffic) {
      totalDurationSeconds += leg.duration_in_traffic.value;
      totalFreeFlowSeconds += leg.duration.value;
      hasTrafficData = true;
    } else {
      totalDurationSeconds += leg.duration.value;
      totalFreeFlowSeconds += leg.duration.value;
    }
  }

  const delayMinutes = hasTrafficData 
    ? (totalDurationSeconds - totalFreeFlowSeconds) / 60 
    : 0;

  console.log('[GOOGLE] 📊 Distancia total:', (totalDistanceMeters / 1000).toFixed(1), 'km');
  console.log('[GOOGLE] ⏱️  Duración con tráfico:', Math.round(totalDurationSeconds / 60), 'min');
  console.log('[GOOGLE] 🚦 Datos de tráfico:', hasTrafficData ? 'SÍ' : 'NO');
  if (hasTrafficData) {
    console.log('[GOOGLE] ⏳ Retraso por tráfico:', delayMinutes.toFixed(1), 'min');
  }

  return {
    points,
    steps,
    distanceMeters: totalDistanceMeters,
    durationSeconds: totalDurationSeconds,
    provider: 'google',
    
    traffic_summary: {
      has_traffic_data: hasTrafficData,
      free_flow_duration_min: totalFreeFlowSeconds / 60,
      traffic_duration_min: totalDurationSeconds / 60,
      delay_minutes: delayMinutes
    }
  };
}

// ============================================================
// 🆕 NUEVA FUNCIÓN HELPER: Encontrar punto más cercano
// ============================================================
function findClosestPointIndex(points, targetLat, targetLng) {
  let minDist = Infinity;
  let closestIdx = 0;
  
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const lat = point.lat;
    const lon = point.lon || point.lng;
    
    // Distancia simple (Pitágoras - suficiente para distancias cortas)
    const dist = Math.sqrt(
      Math.pow(lat - targetLat, 2) + 
      Math.pow(lon - targetLng, 2)
    );
    
    if (dist < minDist) {
      minDist = dist;
      closestIdx = i;
    }
  }
  
  return closestIdx;
}


/**
 * Sistema de caché de rutas
 */
const routeCache = new Map();
// Ruta base (sin pasajeros/velocidad/A-C): evita repetir Google al cambiar esos datos
const RAW_ROUTE_CACHE = new Map();
const RAW_ROUTE_TTL = 10 * 60 * 1000; // 10 min (trafico fresco)
const ROUTE_CACHE_TTL = 60 * 60 * 1000; // 60 minutos
// Cache para alternativas de ruta (mismo TTL que routeCache)
const altRoutesCache = new Map();
// Redondea coordenadas de la llave a 3 decimales (~100 m) por jitter del GPS
const altKey3 = (k) => String(k).replace(/-?\d+\.\d{4,}/g, (m) => Number(m).toFixed(3));
const ALT_ROUTES_CACHE_TTL = 15 * 60 * 1000; // 15 minutos

// --- Control de memoria: limpieza y tope de caches en RAM ---
function _capMap(m, max) { while (m.size > max) m.delete(m.keys().next().value); }
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of RAW_ROUTE_CACHE) if (now - v.ts > 10 * 60 * 1000) RAW_ROUTE_CACHE.delete(k);
  for (const [k, v] of altRoutesCache) if (now - v.timestamp > ALT_ROUTES_CACHE_TTL) altRoutesCache.delete(k);
  for (const [k, v] of weatherCache) if (now - v.timestamp > WEATHER_CACHE_TTL) weatherCache.delete(k);
  _capMap(RAW_ROUTE_CACHE, 60);
  _capMap(routeCache, 150);
  _capMap(altRoutesCache, 100);
  _capMap(weatherCache, 500);
  const mu = process.memoryUsage();
  console.log('[MEM] rss=' + Math.round(mu.rss / 1048576) + 'MB heap=' + Math.round(mu.heapUsed / 1048576) + 'MB route=' + routeCache.size + ' raw=' + RAW_ROUTE_CACHE.size + ' alt=' + altRoutesCache.size + ' wx=' + weatherCache.size);
}, 60 * 1000);

function roundCoords(coordStr) {
  if (!coordStr || typeof coordStr !== 'string') return coordStr;
  // Si tiene waypoints separados por |, redondear cada uno
  if (coordStr.includes('|')) {
    return coordStr.split('|').map(wp => roundCoords(wp.trim())).join('|');
  }
  const parts = coordStr.split(',');
  if (parts.length !== 2) return coordStr;
  const lat = parseFloat(parts[0]);
  const lon = parseFloat(parts[1]);
  if (isNaN(lat) || isNaN(lon)) return coordStr;
  // Redondear a 3 decimales (~110m de tolerancia)
  const roundedLat = Math.round(lat * 1000) / 1000;
  const roundedLon = Math.round(lon * 1000) / 1000;
  return `${roundedLat},${roundedLon}`;
}

function getCacheKey(origin, destination, waypoints, vehicleId, passengers, waypointsStrict = false) {
  // Redondear coordenadas a ~110m para que GPS quieto use cache
  const o = roundCoords(origin);
  const d = roundCoords(destination);
  const w = waypoints ? roundCoords(waypoints) : 'direct';
  const strict = waypointsStrict ? '_strict' : '';
  return `${o}_${d}_${w}_${vehicleId || 'generic'}_${passengers || 1}${strict}`;
}

function getCachedRoute(origin, destination, waypoints, vehicleId, passengers, waypointsStrict = false) {
  const key = getCacheKey(origin, destination, waypoints, vehicleId, passengers, waypointsStrict);
  const cached = routeCache.get(key);
  
  if (cached && Date.now() - cached.timestamp < ROUTE_CACHE_TTL) {
    console.log('[CACHE] ⚡ Cache HIT:', key);
    return cached.data;
  }
  
  return null;
}

function setCachedRoute(origin, destination, waypoints, vehicleId, passengers, data, waypointsStrict = false) {
  const key = getCacheKey(origin, destination, waypoints, vehicleId, passengers, waypointsStrict);
  routeCache.set(key, {
    data,
    timestamp: Date.now()
  });
  console.log('[CACHE] 💾 Ruta guardada en caché:', key);
}

// Limpiar caché cada hora
setInterval(() => {
  const now = Date.now();
  let cleaned = 0;
  for (const [key, value] of routeCache.entries()) {
    if (now - value.timestamp > ROUTE_CACHE_TTL) {
      routeCache.delete(key);
      cleaned++;
    }
  }
  if (cleaned > 0) {
    console.log(`[CACHE] 🧹 Limpiados ${cleaned} rutas expiradas`);
  }
}, 60 * 60 * 1000);




// ==================== ENV ====================
let PORT = Number(process.env.PORT || 3000);
const HERE_API_KEY     = process.env.HERE_API_KEY     || '';
const MAPTILER_KEY     = process.env.MAPTILER_KEY     || '';
const MAPBOX_TOKEN     = process.env.MAPBOX_TOKEN     || '';
console.log('[ENV] GOOGLE_MAPS_API_KEY len =', (GOOGLE_MAPS_API_KEY || '').length);
const TRAFFIC_TTL_MS   = Number(process.env.TRAFFIC_TTL_MS || 60_000);
const OCM_API_KEY      = process.env.OCM_API_KEY      || '';
const EV_COUNTRY_CODE  = process.env.EV_COUNTRY_CODE  || 'CO';
const OCM_ASSUME_CCS2  = String(process.env.OCM_ASSUME_CCS2 || '') === '1'; // ⚙️ heurística DC→CCS2

console.log('[ENV] HERE_API_KEY len =', (HERE_API_KEY || '').length);
console.log('[ENV] MAPTILER_KEY len =', (MAPTILER_KEY || '').length);
console.log('[ENV] OCM_API_KEY set =', !!OCM_API_KEY);
console.log('[ENV] OCM_ASSUME_CCS2 =', OCM_ASSUME_CCS2);
if (!MAPTILER_KEY) console.warn('⚠️  Falta MAPTILER_KEY (MapTiler geocoding)');
if (!HERE_API_KEY) console.warn('⚠️  Falta HERE_API_KEY (autosuggest/revgeocode/rutas/tráfico)');

// Puerto libre automático
const tried = new Set();
const pickPort = async () => {
  const http = require('http');
  while (true) {
    if (tried.has(PORT)) { PORT++; continue; }
    tried.add(PORT);
    const srv = http.createServer(()=>{});
    try {
      await new Promise((res, rej) => srv.listen(PORT, '0.0.0.0', res).once('error', rej));
      await new Promise(r => srv.close(r));
      return PORT;
    } catch { PORT++; }
  }
};

// ============ Utils ============
// ok/parseBBox/haversine/etc.
const ok = v => v !== undefined && v !== null && v !== '';

function parseBBox(bboxStr) {
  const p = String(bboxStr||'').split(',').map(Number);
  if (p.length < 4 || p.some(x => !Number.isFinite(x))) return null;
  const [w,s,e,n] = p; return { w,s,e,n };
}

// Componer "Calle … # …"
function composeAddressName({ street, house, fullLabel }) {
  const clean = s => String(s || '').trim();
  street = clean(street); house = clean(house); fullLabel = clean(fullLabel);
  if (street && house) return `${street} # ${house}`;
  if (street && !house) return street;
  if (house && !street && fullLabel) {
    const m = fullLabel.match(/,\s*([^,]*(?:Calle|Carrera|Cra\.?|KR|Av(?:enida)?|Diagonal|Transversal|Tv|Trv)[^,]*)/i);
    if (m && m[1]) return `${m[1].trim()} # ${house}`;
  }
  return fullLabel || street || house || '';
}

// Extraer vía principal
function extractRoadFromLabel(label='') {
  const m = String(label).match(/\b(Calle|Carrera|Cra\.?|KR|Av(?:enida)?|Diagonal|Transversal|Tv|Trv)\s*[^,]*/i);
  return m ? m[0].replace(/\s+/g,' ').trim() : '';
}
function pickLocalityFrom(obj={}) {
  return obj.neighbourhood || obj.suburb || obj.district || obj.locality || obj.city || obj.town || obj.county || '';
}

// ===== Flexible Polyline -> [{lat, lon}]
function decodeFlexToPoints(polyStr) {
  if (!polyStr || typeof polyStr !== 'string') return [];
  try {
    const decoded = flex.decode(polyStr);
    if (Array.isArray(decoded)) return decoded.map(([lat, lon]) => ({ lat:+(+lat).toFixed(6), lon:+(+lon).toFixed(6) }));
    const coords = decoded?.coordinates || decoded?.polyline || decoded?.points || decoded?.coords || null;
    if (Array.isArray(coords)) return coords.map(([lat, lon]) => ({ lat:+(+lat).toFixed(6), lon:+(+lon).toFixed(6) }));
  } catch {}
  try { // fallback simple
    let i=0;
    const u=()=>{let r=0,s=0,b;do{b=polyStr.charCodeAt(i++)-63;r|=(b&0x1f)<<s;s+=5;}while(b>=0x20);return r;};
    const s=v=>(v&1)?~(v>>1):(v>>1);
    const h=u(); let val=h; const prec=(val&15); val>>=4; const third=val&7; const factor=Math.pow(10,prec);
    let la=0,lo=0,out=[];
    while(i<polyStr.length){ let v=u(); la+=s(v); v=u(); lo+=s(v); if(third) s(u()); out.push({lat:+(la/factor).toFixed(6), lon:+(lo/factor).toFixed(6)}); }
    return out;
  } catch { return []; }
}

// Haversine km
const havKm = (a,b,c,d) => {
  const R=6371, dLat=(c-a)*Math.PI/180, dLon=(d-b)*Math.PI/180;
  const s1=Math.sin(dLat/2)**2, s2=Math.sin(dLon/2)**2;
  const A=s1+Math.cos(a*Math.PI/180)*Math.cos(c*Math.PI/180)*s2;
  return R*2*Math.atan2(Math.sqrt(A),Math.sqrt(1-A));
};

const bboxAround = (lat,lon,km=12) => {
  const dLat = km/111;
  const dLon = km/(111*Math.cos((lat||0)*Math.PI/180));
  const w = lon-dLon, e = lon+dLon, s = lat-dLat, n = lat+dLat;
  return `${w.toFixed(5)},${s.toFixed(5)},${e.toFixed(5)},${n.toFixed(5)}`;
};

// --- Normalización de conectores (Colombia) ---
function classifyConnectorName(name='') {
  const s = String(name).toLowerCase().replace(/\s+/g,' ').trim();
  const has = (rx) => rx.test(s);
  const isDC = has(/\bdc\b|carga\s*rápida|carga\s*rapida|rápida|rapida/);

  if (has(/\b(j1772|type\s*1|tipo\s*1|yazaki)\b/)) return { code:'type1', label:'Tipo 1 (J1772)', kind:'ac' };
  if (has(/\b(ccs\s*1|combo\s*1|sae\s*combo|ccs1)\b/))   return { code:'ccs1',  label:'CCS1', kind:'dc' };
  if (has(/\b(type\s*2|tipo\s*2|mennekes)\b/))          return { code:'type2', label:'Tipo 2 (Mennekes)', kind: isDC ? 'dc' : 'ac' };
  if (has(/\b(ccs\s*2|combo\s*2|ccs2)\b/))              return { code:'ccs2',  label:'CCS2', kind:'dc' };
  if (has(/\b(chademo|cha-de-mo|cha de mo)\b/))         return { code:'chademo', label:'CHAdeMO', kind:'dc' };
  if (has(/\b(gb\/?t|gbt|g b t)\b/))                    return { code:(isDC?'gbtdc':'gbtac'), label:(isDC?'GB/T DC':'GB/T'), kind:(isDC?'dc':'ac') };
  if (has(/\bschuko\b|\bnema\b|domiciliario|hogar|toma\b/))
    return { code:'schuko', label:'Schuko/NEMA', kind:'ac' };
  return { code:'other', label:(name||'Otro'), kind: isDC?'dc':'ac' };
}

function normalizeChargerConnectors(ch) {
  const arr = Array.isArray(ch.connectors) ? ch.connectors : [];

  // Normalizamos cada conector
  const mapped = arr.map(c => {
    const rawName = c.type || c.name || c.connector || '';
    const { code: baseCode, label: baseLabel, kind } = classifyConnectorName(rawName);

    let power = Number(c.power_kw ?? c.powerKW ?? c.power ?? c.kw);
    power = Number.isFinite(power) ? power : null;

    const quantity = Number(c.quantity ?? c.count ?? 1) || 1;
    const current  = (c.current || (kind === 'dc' ? 'DC' : 'AC') || '').toUpperCase();

    // --- precio por kWh a nivel de conector (acepta número o string) ---
    let priceKwh = null;
    if (c.price_kwh_cop !== undefined && c.price_kwh_cop !== null) {
      const p = Number(c.price_kwh_cop);
      if (Number.isFinite(p) && p > 0) priceKwh = p;
    }

    // Si OCM deja "other", etiquetar como ac_unknown/dc_unknown
    let code  = baseCode;
    let label = baseLabel;
    if (code === 'other') {
      if (current === 'DC') { code = 'dc_unknown'; label = 'DC (desconocido)'; }
      else                  { code = 'ac_unknown'; label = 'AC (desconocido)'; }
    }

    return {
      code,
      type: label,
      power_kw: power,
      current,
      quantity,
      price_kwh_cop: priceKwh,
    };
  });

  const codes = [...new Set(mapped.map(m => m.code).filter(Boolean))];

  // Potencia máxima global del sitio
  let maxKw = Number.isFinite(Number(ch.power_kw)) ? Number(ch.power_kw) : null;
  for (const m of mapped) {
    if (Number.isFinite(m.power_kw)) {
      maxKw = Math.max(maxKw ?? 0, m.power_kw);
    }
  }

  // --- rango min/máx de precios del sitio (acepta número o string) ---
  const rawMin =
    ch.min_price_kwh_cop ??
    ch.precio_min_kwh_cop ??
    ch['precio_mín_kwh_cop'] ??
    null;

  const rawMax =
    ch.max_price_kwh_cop ??
    ch.precio_max_kwh_cop ??
    ch['precio_máx_kwh_cop'] ??
    null;

  let minPrice = null;
  let maxPrice = null;

  if (rawMin != null) {
    const p = Number(rawMin);
    if (Number.isFinite(p) && p > 0) minPrice = p;
  }
  if (rawMax != null) {
    const p = Number(rawMax);
    if (Number.isFinite(p) && p > 0) maxPrice = p;
  }

  // Si no hay min/max a nivel de sitio, se derivan de los conectores
  for (const m of mapped) {
    if (typeof m.price_kwh_cop === 'number') {
      const p = m.price_kwh_cop;
      if (minPrice == null || p < minPrice) minPrice = p;
      if (maxPrice == null || p > maxPrice) maxPrice = p;
    }
  }

  // 👇 DEBUG AGREGADO AQUÍ
  console.log('[NORMALIZE]', ch.name, {
    min: minPrice,
    max: maxPrice,
    connectors: mapped.map(c => ({ 
      type: c.type, 
      precio_original: ch.connectors.find(x => x.type === c.type)?.price_kwh_cop,
      precio_mapeado: c.price_kwh_cop 
    }))
  });

  return {
    ...ch,
    power_kw: maxKw,
    connectors: mapped,
    connector_codes: codes,
    min_price_kwh_cop: minPrice,
    max_price_kwh_cop: maxPrice,
  };
}

// Heurísticas para inferir conectores desconocidos
function inferUnknownConnectors(ch) {
  const conns = Array.isArray(ch.connectors) ? ch.connectors.slice() : [];
  for (const c of conns) {
    const code = String(c.code||'');
    const curr = String(c.current||'').toUpperCase();
    const kw   = Number(c.power_kw || ch.power_kw || 0);

    // DC desconocido → CCS2 (si activas la flag)
    if ((code === 'dc_unknown' || /desconocid/i.test(c.type)) && curr === 'DC' && OCM_ASSUME_CCS2) {
      c.code = 'ccs2'; c.type = 'CCS2'; c.current = 'DC'; continue;
    }

    // AC desconocido: ≥ 7kW → Type 2; ≤ 3.7kW → Schuko/NEMA
    if ((code === 'ac_unknown' || /desconocid/i.test(c.type)) && curr === 'AC') {
      if (kw >= 7)      { c.code = 'type2';  c.type = 'Tipo 2 (Mennekes)'; c.current = 'AC'; continue; }
      if (kw > 0 && kw <= 3.7) { c.code = 'schuko'; c.type = 'Schuko/NEMA'; c.current = 'AC'; continue; }
    }
  }
  ch.connectors = conns;
  ch.connector_codes = [...new Set(conns.map(x => x.code).filter(Boolean))];
  return ch;
}

// ==================== EV CHARGERS (local + fallback OCM) ====================
const EV_CACHE_TTL_MS = Number(process.env.EV_CACHE_TTL_MS || 300_000);
const DATA_DIR  = path.join(__dirname, 'data');
const LOCAL_JSON =
  process.env.LOCAL_CHARGERS_JSON ||
  path.join(DATA_DIR, `chargers_${EV_COUNTRY_CODE}.json`);
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}

let _evMem = { ts: 0, items: [] };
function _readLocalEv() {
  try {
    const raw = fs.readFileSync(LOCAL_JSON, 'utf8');
    const parsed = JSON.parse(raw);
    const base = Array.isArray(parsed) ? parsed : (parsed.items || []);
    
    // 👇 BUSCA COGUA ESPECÍFICAMENTE
    const cogua = base.find(x => x.name && x.name.includes('Cogua'));
    if (cogua) {
      console.log('[DEBUG COGUA RAW]', JSON.stringify(cogua, null, 2));
    } else {
      console.log('[DEBUG] NO SE ENCONTRÓ COGUA EN EL JSON');
    }
    
    return base.map(normalizeChargerConnectors);
  } catch (e) {
    console.warn('[EV] No pude leer dataset local:', LOCAL_JSON, e.message);
    return [];
  }
}
function _getEvItems() {
  const now = Date.now();
  if (now - _evMem.ts < EV_CACHE_TTL_MS && _evMem.items.length) return _evMem.items;
  _evMem = { ts: now, items: _readLocalEv() };
  return _evMem.items;
}
function _parseBbox(s) {
  const a = (s || '').split(',').map(Number);
  return (a.length === 4 && a.every(Number.isFinite)) ? a : null; // [w,s,e,n]
}
function _inBbox(m, w, s, e, n) {
  return m.lon >= w && m.lon <= e && m.lat >= s && m.lat <= n;
}

// ---- OCM helpers ----
function _normalizeOcmItem(it) {
  const addr = it.AddressInfo || {}; // <-- bugfix: antes no estaba definido

  const connectors = (Array.isArray(it.Connections) ? it.Connections : []).map(c => {
    const typeName =
      c.ConnectionType?.FormalName ||
      c.ConnectionType?.Title ||
      c.ConnectionType?.Comments ||
      c.Comments ||
      '';

    const power =
      (typeof c.PowerKW === 'number' ? c.PowerKW : null) ??
      ((c.Amps && c.Voltage) ? (c.Amps * c.Voltage) / 1000 : null);

    let current = (c.CurrentType?.Title || '').toUpperCase();
    if (!current) current = c.Level?.IsFastChargeCapable ? 'DC' : 'AC';

    const quantity = typeof c.Quantity === 'number' ? c.Quantity : 1;

    return { type: (typeName || '').trim() || 'Desconocido', power_kw: power ?? null, current, quantity };
  });

  const powerKw = connectors.reduce((m, c) => (typeof c.power_kw === 'number' ? Math.max(m ?? 0, c.power_kw) : m), null);

  return {
    id: it.ID ? `ocm:${it.ID}` : `ocm:${Math.random().toString(36).slice(2)}`,
    name: addr.Title || it.OperatorInfo?.Title || 'Punto de carga',
    address: [addr.AddressLine1, addr.AddressLine2, addr.Town, addr.StateOrProvince].filter(Boolean).join(', '),
    lat: Number(addr.Latitude),
    lon: Number(addr.Longitude),
    network: it.OperatorInfo ? (it.OperatorInfo.Title || null) : null,
    status: it.StatusType ? (it.StatusType.IsOperational ? 'Operational' : (it.StatusType.Title || 'Unknown')) : 'Unknown',
    is_operational: it.StatusType ? !!it.StatusType.IsOperational : true,
    last_updated: it.DateLastStatusUpdate || it.DateLastVerified || it.DateLastConfirmed || it.DateCreated || null,
    power_kw: powerKw,
    connectors,
    provider: 'ocm'
  };
}
async function _fetchOcmByBbox({ west, south, east, north, limit = 300 }) {
  const url = 'https://api.openchargemap.io/v3/poi';
  const params = {
    key: OCM_API_KEY || undefined,
    countrycode: EV_COUNTRY_CODE,
    boundingbox: `${south},${west},${north},${east}`, // OCM usa S,W,N,E
    compact: true,
    verbose: false,
    maxresults: String(limit),
  };
  const { data } = await axios.get(url, { params, timeout: 12000 });
  const arr = Array.isArray(data) ? data : [];
  return arr
    .map(_normalizeOcmItem)
    .map(normalizeChargerConnectors)
    .map(inferUnknownConnectors);
}
function _mergeLocalWithOcm(localArr, ocmArr) {
  // Haversine en metros
  const distM = (a,b) => {
    const R=6371000;
    const dLat=(b.lat-a.lat)*Math.PI/180, dLon=(b.lon-a.lon)*Math.PI/180;
    const s1=Math.sin(dLat/2)**2, s2=Math.sin(dLon/2)**2;
    const A=s1+Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*s2;
    return R*2*Math.atan2(Math.sqrt(A),Math.sqrt(1-A));
  };

  const THRESHOLD_M = 200; // empareja si están a < 200 m

  return localArr.map(m => {
    const localHasKnown =
      Array.isArray(m.connectors) &&
      m.connectors.some(c => String(c?.type||'').toLowerCase() !== 'desconocido' &&
                             !String(c?.code||'').includes('unknown'));

    if (localHasKnown) return m; // ya conocidos, no tocamos

    // busca el OCM más cercano dentro del umbral
    let best = null, bestD = Infinity;
    for (const o of ocmArr) {
      const d = distM({lat:m.lat,lon:m.lon},{lat:o.lat,lon:o.lon});
      if (d < bestD) { bestD = d; best = o; }
    }

    if (best && bestD <= THRESHOLD_M && Array.isArray(best.connectors) && best.connectors.length) {
      return normalizeChargerConnectors(
        inferUnknownConnectors({
          ...m,
          connectors: best.connectors,
          connector_codes: best.connector_codes,
          power_kw: m.power_kw ?? best.power_kw,
          network: m.network ?? best.network,
          provider: 'local+ocm'
        })
      );
    }
    return m; // sin match cercano, se queda igual
  });
}

// ===== CARGADORES LOCALES (chargers_CO.json) =====================
const _chargersFile = path.join(__dirname, 'data', 'chargers_CO.json');

let _chargersCache = {
  mtimeMs: 0,
  items: [],
};

function getLocalChargers() {
  try {
    const stat = fs.statSync(_chargersFile);
    if (!_chargersCache.items.length || stat.mtimeMs !== _chargersCache.mtimeMs) {
      const raw = fs.readFileSync(_chargersFile, 'utf8');
      const data = JSON.parse(raw);
      _chargersCache = {
        mtimeMs: stat.mtimeMs,
        items: Array.isArray(data) ? data : [],
      };
      console.log('[ev] local chargers reloaded:', _chargersCache.items.length);
    }
    return _chargersCache.items;
  } catch (err) {
    console.error('[ev] error loading local chargers:', err);
    return [];
  }
}

function parseBboxLonLat(str) {
  const parts = String(str || '')
    .split(',')
    .map(p => Number(p.trim()));

  if (parts.length !== 4 || parts.some(v => !Number.isFinite(v))) {
    return null;
  }

  const [w, s, e, n] = parts; // lonW, latS, lonE, latN
  return { w, s, e, n };
}

// SOLO dataset local, filtrado por bbox
// SOLO dataset local, filtrado por bbox
async function handleEvChargers(req, res) {
  try {
    // 1) leemos bbox de la query
    const bboxStr = (req.query.bbox || req.query.bboxLonLat || '')
      .toString()
      .trim();

    const arr = _parseBbox(bboxStr);
    if (!arr) {
      console.warn('[EV] /ev/chargers sin bbox o bbox inválido:', bboxStr);
      return res.status(400).json({ error: 'Missing or invalid bbox' });
    }

    const [w, s, e, n] = arr;
    const limit = Number(req.query.limit || 500);

    // 2) cargamos TODOS los cargadores locales (ya normalizados)
    const local = _getEvItems(); // función que ya tienes arriba

    // 3) filtramos por bbox
    const items = local.filter((p) => {
      const lat = Number(p.lat ?? p.latitude);
      const lon = Number(p.lon ?? p.longitude);

      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
      return lon >= w && lon <= e && lat >= s && lat <= n;
    });

    console.log(
      '[EV] /ev/chargers bbox=%s -> %d items',
      bboxStr,
      items.length
    );

    const sliced = items.slice(0, Math.max(0, limit));

    // 4) respondemos
    return res.json({
      provider: 'local',
      source: 'local',
      count: sliced.length,
      items: sliced,
    });
  } catch (err) {
    console.error('[ev/chargers] local handler error:', err);
    return res.status(500).json({
      error: 'EV chargers failed',
      details: err.message,
    });
  }
}

app.get('/ev/chargers', handleEvChargers);
app.get('/chargers', handleEvChargers);

const availabilityCache = new Map();

// ===== SISTEMA DE COMENTARIOS Y FOTOS =====
// Estructura: siteId -> array de comentarios
const commentsCache = new Map();

// Estructura: siteId -> array de fotos (base64 o URLs)
const photosCache = new Map();

// Configuración
const COMMENTS_CONFIG = {
  MAX_LENGTH: 500,                    // Máximo caracteres por comentario
  MAX_PER_USER_PER_SITE: 3,          // Máximo 3 comentarios por usuario por sitio
  COOLDOWN: 2 * 60 * 1000,           // 2 minutos entre comentarios
  MAX_PHOTOS_PER_COMMENT: 3,         // Máximo 3 fotos por comentario
  PHOTO_MAX_SIZE_MB: 5,              // Máximo 5MB por foto
};

// ===== SISTEMA ANTI-SPAM =====
const userUpdateCache = new Map();

const SPAM_CONFIG = {
  MAX_UPDATES_PER_SITE: 3,
  TIME_WINDOW: 5 * 60 * 1000,
  COOLDOWN_BETWEEN_UPDATES: 30 * 1000,
};

const AVAIL_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas

// Limpieza periódica de datos expirados
setInterval(() => {
  const now = Date.now();
  for (const [key, data] of availabilityCache.entries()) {
    if (now - data.timestamp > AVAIL_TTL_MS) {
      availabilityCache.delete(key);
    }
  }
}, 15 * 60 * 1000); // cada 15 min

// ===== ENDPOINT: actualizar disponibilidad =====
app.post('/ev/availability', (req, res) => {
  try {
    const { siteId, connectorType, connectorCurrent, connectorKw, available } = req.body;

    if (!siteId || available === undefined) {
      return res.status(400).json({ error: 'Missing siteId or available' });
    }

    const userIP = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();
    
    // Inicializar usuario
    if (!userUpdateCache.has(userIP)) {
      userUpdateCache.set(userIP, new Map());
    }
    
    const userSites = userUpdateCache.get(userIP);

    // 🔧 FIX: Rate limit por siteId+connectorKey, no solo por siteId
    // Así un usuario puede reportar diferentes cargadores del mismo sitio
    const connectorKey = `${siteId}|${connectorType}|${connectorCurrent}|${connectorKw}`;
    
    // Verificar rate limits
    if (userSites.has(connectorKey)) {
      const siteHistory = userSites.get(connectorKey);
      const lastUpdate = siteHistory.lastUpdate;
      
      // REGLA 1: Cooldown por conector específico
      if (now - lastUpdate < SPAM_CONFIG.COOLDOWN_BETWEEN_UPDATES) {
        const waitTime = Math.ceil((SPAM_CONFIG.COOLDOWN_BETWEEN_UPDATES - (now - lastUpdate)) / 1000);
        console.log(`[SPAM] Usuario debe esperar ${waitTime}s`);
        return res.status(429).json({ 
          error: 'rate_limit',
          message: `Por favor espera ${waitTime} segundos antes de actualizar este cargador nuevamente`,
          waitSeconds: waitTime
        });
      }
      
      // REGLA 2: Límite en ventana por conector
      const windowStart = now - SPAM_CONFIG.TIME_WINDOW;
      const recentUpdates = siteHistory.updates.filter(t => t > windowStart);
      
      if (recentUpdates.length >= SPAM_CONFIG.MAX_UPDATES_PER_SITE) {
        console.log(`[SPAM] Usuario excedió límite`);
        return res.status(429).json({ 
          error: 'spam_detected',
          message: 'Has alcanzado el límite de actualizaciones para este cargador. Intenta más tarde.',
        });
      }
      
      siteHistory.lastUpdate = now;
      siteHistory.count++;
      siteHistory.updates = [...recentUpdates, now];
    } else {
      userSites.set(connectorKey, {
        lastUpdate: now,
        count: 1,
        updates: [now]
      });
    }
    
    // Guardar con votación
    const key = connectorKey;
    const autoExpire = available < 2 ? now + AVAIL_TTL_MS : null;
    
    const prevData = availabilityCache.get(key) || {};
    const votes = prevData.votes || [];
    
    // 🔧 FIX: Reemplazar voto anterior del mismo usuario si existe
    const filteredVotes = votes.filter(v => v.userIP !== userIP);
    filteredVotes.push({
      value: available,
      userIP: userIP,
      timestamp: now
    });
    
    const recentVotes = filteredVotes.filter(v => now - v.timestamp < 10 * 60 * 1000);

    // 🔧 FIX: Usar el valor mínimo reportado (más conservador para disponibilidad)
    // Si alguien reporta 3 disponibles, mostrar 3, no el promedio con el valor original
    const minAvail = Math.min(...recentVotes.map(v => v.value));
    
    availabilityCache.set(key, {
      avail: minAvail,
      timestamp: now,
      autoExpire: autoExpire,
      votes: recentVotes,
      voteCount: recentVotes.length
    });

    console.log(`[AVAIL] Updated ${key} → ${minAvail} (${recentVotes.length} votos)${autoExpire ? ' (expira en 2h)' : ''}`);

    // 🔧 FIX: Emitir el valor mínimo inmediatamente a todos los clientes
    io.emit('availability:updated', {
      siteId: siteId,
      connectorType: connectorType,
      connectorCurrent: connectorCurrent,
      connectorKw: connectorKw,
      available: minAvail,
      voteCount: recentVotes.length
    });

    console.log(`[WS] Evento emitido: availability:updated para ${siteId}`);

    return res.json({ 
      ok: true, 
      key, 
      available: minAvail,
      voteCount: recentVotes.length
    });
  } catch (e) {
    console.error('[AVAIL] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// ===== ENDPOINT: agregar comentario =====
app.post('/ev/comments', (req, res) => {
  try {
    const { siteId, text, rating } = req.body;

    if (!siteId || !text) {
      return res.status(400).json({ error: 'Missing siteId or text' });
    }

    // Validar longitud
    if (text.length > COMMENTS_CONFIG.MAX_LENGTH) {
      return res.status(400).json({ 
        error: 'comment_too_long',
        message: `El comentario no puede exceder ${COMMENTS_CONFIG.MAX_LENGTH} caracteres`
      });
    }

    const userIP = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();

    // Anti-spam: verificar cooldown
    const siteComments = commentsCache.get(siteId) || [];
    const userRecentComments = siteComments.filter(
      c => c.userIP === userIP && (now - c.timestamp) < COMMENTS_CONFIG.COOLDOWN
    );

    if (userRecentComments.length > 0) {
      const waitTime = Math.ceil((COMMENTS_CONFIG.COOLDOWN - (now - userRecentComments[0].timestamp)) / 1000);
      return res.status(429).json({
        error: 'rate_limit',
        message: `Por favor espera ${waitTime} segundos antes de comentar nuevamente`,
        waitSeconds: waitTime
      });
    }

    // Anti-spam: máximo de comentarios por usuario
    const userComments = siteComments.filter(c => c.userIP === userIP);
    if (userComments.length >= COMMENTS_CONFIG.MAX_PER_USER_PER_SITE) {
      return res.status(429).json({
        error: 'max_comments',
        message: 'Has alcanzado el límite de comentarios para este cargador'
      });
    }

    // Crear comentario
    const comment = {
      id: `${siteId}_${now}_${Math.random().toString(36).substr(2, 9)}`,
      text: text.trim(),
      rating: rating ? Math.max(1, Math.min(5, rating)) : null,
      userIP: userIP,
      timestamp: now,
      photos: []
    };

    // Guardar
    siteComments.push(comment);
    commentsCache.set(siteId, siteComments);

    console.log(`[COMMENT] Nuevo comentario en ${siteId}: "${text.substring(0, 50)}..."`);

    // Emitir evento WebSocket
    io.emit('comment:added', {
      siteId: siteId,
      comment: {
        id: comment.id,
        text: comment.text,
        rating: comment.rating,
        timestamp: comment.timestamp,
        photos: comment.photos
      }
    });

    console.log(`[WS] Evento emitido: comment:added para ${siteId}`);

    return res.json({
      ok: true,
      comment: {
        id: comment.id,
        text: comment.text,
        rating: comment.rating,
        timestamp: comment.timestamp
      }
    });

  } catch (e) {
    console.error('[COMMENT] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// ===== ENDPOINT: obtener comentarios =====
app.get('/ev/comments', (req, res) => {
  try {
    const { siteId } = req.query;

    if (!siteId) {
      return res.status(400).json({ error: 'Missing siteId' });
    }

    const comments = commentsCache.get(siteId) || [];

    // Ordenar por más reciente primero
    const sorted = comments
      .sort((a, b) => b.timestamp - a.timestamp)
      .map(c => ({
        id: c.id,
        text: c.text,
        rating: c.rating,
        timestamp: c.timestamp,
        photos: c.photos,
      }));

    return res.json({
      siteId: siteId,
      comments: sorted,
      count: sorted.length
    });

  } catch (e) {
    console.error('[COMMENT] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});


// ===== REPORTE DE ESTADO DE ESTACIÓN (Comunidad) =====
const stationStatusCache = new Map(); // siteId -> { reports: [], summary: {} }
const STATUS_OPTIONS = ['funcionando', 'parcial', 'fuera_de_servicio', 'cola', 'cerrado'];
const STATUS_TTL = 4 * 60 * 60 * 1000; // Reportes válidos por 4 horas
const QUEUE_TTL = 30 * 60 * 1000; // Reportes de COLA expiran en 30 min
const STATUS_COOLDOWN = 5 * 60 * 1000; // 5 min entre reportes del mismo usuario
const statusUserCache = new Map(); // userIP -> { siteId -> lastReport }

// POST: reportar estado
app.post('/ev/station-status', (req, res) => {
  try {
    const { siteId, status, queueVehicles, details, siteName, lat, lon } = req.body;
    
    if (!siteId || !status || !STATUS_OPTIONS.includes(status)) {
      return res.status(400).json({ 
        error: 'invalid_status',
        message: `Estado debe ser uno de: ${STATUS_OPTIONS.join(', ')}`
      });
    }
    
    const userIP = req.ip || req.connection.remoteAddress || 'unknown';
    const now = Date.now();
    
    // Anti-spam: cooldown por usuario por estación
    if (!statusUserCache.has(userIP)) statusUserCache.set(userIP, new Map());
    const userSites = statusUserCache.get(userIP);
    
    if (userSites.has(siteId)) {
      const lastReport = userSites.get(siteId);
      if (now - lastReport < STATUS_COOLDOWN) {
        const wait = Math.ceil((STATUS_COOLDOWN - (now - lastReport)) / 1000);
        return res.status(429).json({
          error: 'cooldown',
          message: `Espera ${wait}s antes de reportar esta estación de nuevo`,
          waitSeconds: wait
        });
      }
    }
    userSites.set(siteId, now);
    
    // Guardar reporte
    if (!stationStatusCache.has(siteId)) stationStatusCache.set(siteId, { reports: [] });
    const stationData = stationStatusCache.get(siteId);
    
    // Limpiar reportes expirados — cola expira en 30min, otros en 4h
    stationData.reports = stationData.reports.filter(r => {
      const ttl = r.status === 'cola' ? QUEUE_TTL : STATUS_TTL;
      return now - r.timestamp < ttl;
    });
    
    stationData.reports.push({
      status,
      queueVehicles: queueVehicles || null,
      details: details ? details.substring(0, 200) : null,
      timestamp: now,
      userIP
    });
    
    // Calcular resumen (estado más reportado)
    const statusCounts = {};
    stationData.reports.forEach(r => {
      statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    });
    const topStatus = Object.entries(statusCounts).sort((a, b) => b[1] - a[1])[0];
    const avgQueue = stationData.reports
      .filter(r => r.queueVehicles != null)
      .reduce((acc, r, _, arr) => acc + r.queueVehicles / arr.length, 0);
    
    stationData.summary = {
      currentStatus: topStatus[0],
      reportCount: stationData.reports.length,
      avgQueueVehicles: avgQueue > 0 ? Math.round(avgQueue) : null,
      lastReport: now,
      statusBreakdown: statusCounts
    };
    
    console.log(`[STATUS] 📊 ${siteId}: ${status} (${stationData.reports.length} reportes, top=${topStatus[0]})`);
    
    // Enviar email de notificación
    sendReportEmail({ siteId, siteName, status, queueVehicles, details, userIP, lat, lon });
    
    // Emitir a todos los clientes
    io.emit('station:status', {
      siteId,
      summary: stationData.summary
    });
    
    return res.json({ ok: true, summary: stationData.summary });
    
  } catch (e) {
    console.error('[STATUS] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// GET: obtener estado de una estación
app.get('/ev/station-status', (req, res) => {
  try {
    const { siteId } = req.query;
    if (!siteId) return res.status(400).json({ error: 'Missing siteId' });
    
    const now = Date.now();
    const stationData = stationStatusCache.get(siteId);
    
    if (!stationData || stationData.reports.length === 0) {
      return res.json({ siteId, summary: null, reports: [] });
    }
    
    // Limpiar expirados — cola 30min, otros 4h
    stationData.reports = stationData.reports.filter(r => {
      const ttl = r.status === 'cola' ? QUEUE_TTL : STATUS_TTL;
      return now - r.timestamp < ttl;
    });
    
    if (stationData.reports.length === 0) {
      return res.json({ siteId, summary: null, reports: [] });
    }
    
    // Reportes recientes (sin IP)
    const recentReports = stationData.reports
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, 10)
      .map(r => ({
        status: r.status,
        queueVehicles: r.queueVehicles,
        details: r.details,
        timestamp: r.timestamp,
        timeAgo: Math.round((now - r.timestamp) / 60000)
      }));
    
    return res.json({
      siteId,
      summary: stationData.summary,
      reports: recentReports
    });
    
  } catch (e) {
    console.error('[STATUS] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});


// ===== ENDPOINT: obtener disponibilidad =====
app.get('/ev/availability', (req, res) => {
  try {
    const { siteId } = req.query;
    const now = Date.now();

    if (!siteId) {
      // Devolver todo el caché (filtrado por expiración)
      const all = {};
      for (const [key, data] of availabilityCache.entries()) {
        // Verificar si expiró
        if (data.autoExpire && now > data.autoExpire) {
          availabilityCache.delete(key); // Eliminar expirado
          console.log(`[AVAIL] Auto-expirado: ${key}`);
          continue;
        }
        all[key] = data.avail;
      }
      return res.json(all);
    }

    // Filtrar por siteId
    const filtered = {};
    for (const [key, data] of availabilityCache.entries()) {
      if (key.startsWith(siteId + '|')) {
        // Verificar si expiró
        if (data.autoExpire && now > data.autoExpire) {
          availabilityCache.delete(key);
          console.log(`[AVAIL] Auto-expirado: ${key}`);
          continue;
        }
        filtered[key] = data.avail;
      }
    }

    return res.json(filtered);
  } catch (e) {
    console.error('[AVAIL] Error:', e);
    return res.status(500).json({ error: 'Internal error' });
  }
});

// ==================== DEBUG ====================
// ==================== CLIMA ====================
app.get('/weather', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lon = parseFloat(req.query.lon);
    if (isNaN(lat) || isNaN(lon)) {
      return res.status(400).json({ error: 'lat y lon son requeridos' });
    }
    const weather = await getWeatherAt(lat, lon);
    if (!weather) {
      return res.status(502).json({ error: 'No se pudo obtener el clima' });
    }
    const wf = calculateWeatherFactor(weather);
    res.json({
      ...weather,
      consumption_factor: wf.factor,
      factor_details: wf.details,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    providers: { routing: 'HERE', places: 'Google+MT+Nomi+Overpass', traffic: 'HERE' },
    env: { PORT, hasHere: !!HERE_API_KEY, hasMapTiler: !!MAPTILER_KEY, trafficTTLms: TRAFFIC_TTL_MS }
  });
});
app.get('/debug/keys', (_req, res) => {
  const mask = k => k ? (k.slice(0,4)+'...'+k.slice(-4)) : '';
  res.json({ here: mask(HERE_API_KEY), maptiler: mask(MAPTILER_KEY), openweather: mask(OPENWEATHER_API_KEY) });
});

/* ==================== PLACES ==================== */
// ===== ENDPOINT RÁPIDO DE BÚSQUEDA (solo HERE Autosuggest) =====
app.get('/places-fast', async (req, res) => {
  try {
    const { q, at, lang, limit } = req.query;
    
    // Lugares populares si no hay query
    if (!q || q.trim().length === 0) {
      return res.json({
        items: [
          { name: 'Centro Comercial Unicentro', lat: 4.6704, lon: -74.0565, address: 'Calle 127 #15A-24, Bogotá' },
          { name: 'Aeropuerto El Dorado', lat: 4.7016, lon: -74.1469, address: 'Av. El Dorado #103-8, Bogotá' },
          { name: 'Centro Andino', lat: 4.6649, lon: -74.0542, address: 'Carrera 11 #82-71, Bogotá' },
          { name: 'Parque de la 93', lat: 4.6762, lon: -74.0485, address: 'Calle 93A, Bogotá' },
          { name: 'Usaquén', lat: 4.7026, lon: -74.0309, address: 'Localidad de Usaquén' },
          { name: 'Plaza de Bolívar', lat: 4.5981, lon: -74.0758, address: 'Carrera 7 #11-10, Bogotá' },
          { name: 'Salitre Plaza', lat: 4.6541, lon: -74.1036, address: 'Carrera 68C #24B-60, Bogotá' },
          { name: 'Centro Comercial Titán Plaza', lat: 4.6956, lon: -74.0871, address: 'Calle 80 #69A-50, Bogotá' },
        ]
      });
    }
    
    const query = q.trim();
    const cacheKey = `fast_${sKey(query)}_${sLoc(at)}`;
    // FILTRO DE LONGITUD MINIMA (reduccion de costos Google API)
    if (query.length < 4) {
      console.log(`[SEARCH-FAST] Query muy corta ignorada: "${query}"`);
      return res.json({ items: [], provider: 'min_length' });
    }
    
    // Verificar caché
    const cached = searchCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < SEARCH_CACHE_TTL) {
      console.log(`[SEARCH-FAST] ⚡ Cache HIT: "${query}"`);
      return res.json(cached.data);
    }
    
    console.log(`[SEARCH-FAST] 🔍 Buscando con Google: "${query}"`);
    const startTime = Date.now();
    
    if (!GOOGLE_MAPS_API_KEY) {
      console.warn('[SEARCH-FAST] ⚠️ GOOGLE_MAPS_API_KEY no configurada');
      return res.json({ items: [] });
    }
    
    const atParts = (at || '4.60971,-74.08175').split(',').map(Number);
    let items = [];
    
    // Detectar si es dirección colombiana (contiene # o patrones como "calle XX", "cra XX")
    const looksLikeAddress = /#/.test(query) || 
      /\b(calle|cll|carrera|cra|kr|diagonal|diag|transversal|tv|avenida|av)\s*\d+\s+\d/i.test(query);
    
    if (looksLikeAddress) {
      // Google Geocoding API — mejor para direcciones exactas
      const response = await geoGet(
        'https://maps.googleapis.com/maps/api/geocode/json',
        {
          params: {
            address: query + ', Colombia',
            key: GOOGLE_MAPS_API_KEY,
            language: lang || 'es',
            region: 'co',
            components: 'country:CO',
          },
          timeout: 3000,
        }
      );
      
      items = (response.data.results || [])
        .filter(r => r.geometry?.location)
        .map(r => ({
          name: r.formatted_address || '',
          lat: r.geometry.location.lat,
          lon: r.geometry.location.lng,
          address: r.formatted_address || '',
        }))
        .slice(0, parseInt(limit) || 10);
    } else {
      // Google Places Text Search (New API) — cobra solo por campos solicitados
      const response = await axios.post(
        'https://places.googleapis.com/v1/places:searchText',
        {
          textQuery: query,
          languageCode: lang || 'es',
          regionCode: 'co',
          locationBias: {
            circle: {
              center: { latitude: atParts[0] || 4.6097, longitude: atParts[1] || -74.0817 },
              radius: 50000.0
            }
          },
          maxResultCount: 5
        },
        {
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
            'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location'
          },
          timeout: 3000,
        }
      );
      
      items = (response.data.places || [])
        .filter(r => r.location)
        .map(r => ({
          name: r.displayName?.text || '',
          lat: r.location.latitude,
          lon: r.location.longitude,
          address: r.formattedAddress || r.displayName?.text || '',
        }))
        .slice(0, parseInt(limit) || 10);
    }
    
    items = items.map(({ _score, ...rest }) => rest);

    const result = { items, provider: 'google+mt+nomi+overpass' };
    searchCache.set(cacheKey, {
      data: result,
      timestamp: Date.now()
    });
    markSearchDirty();
    
    const elapsed = Date.now() - searchStart;
    console.log(`[SEARCH] ✅ ${items.length} resultados en ${elapsed}ms para "${rawQ}"`);

    return res.json(result);
    
  } catch (error) {
    console.error('[SEARCH-FAST] ❌ Error:', error.message);
    return res.json({ items: [] });
  }
});

// 🔍 Google Places Autocomplete - búsqueda rápida con Google
app.get('/places-google', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q || q.length < 4) {
      if (q) console.log(`[SEARCH-GOOGLE] Query muy corta ignorada: "${q}"`);
      return res.json({ items: [], provider: 'min_length' });
    }
    
    const at = String(req.query.at || '4.6097,-74.0817');
    const [lat, lon] = at.split(',').map(Number);
    
    // 🆕 CACHE: redondear coords a ~1km para mayor hit rate
    const atKey = (Number.isFinite(lat) && Number.isFinite(lon)) 
      ? `${lat.toFixed(2)},${lon.toFixed(2)}` 
      : 'no-loc';
    const cacheKey = `google_${sKey(q)}_${sLoc(at)}`;
    const _gc = searchCache.get(cacheKey);
    if (_gc && _gc.data && Array.isArray(_gc.data.items)) fixMuniItems(_gc.data.items);
    const cached = searchCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < SEARCH_CACHE_TTL) {
      console.log(`[SEARCH-GOOGLE] ⚡ Cache HIT: "${q}"`);
      return res.json(cached.data);
    }
    
    // Google Text Search
    const params = {
      query: q + ' Colombia',
      key: GOOGLE_MAPS_API_KEY,
      language: 'es',
      region: 'co',
    };
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      params.location = `${lat},${lon}`;
      params.radius = 100000;
    }
    
    const r = await axios.post('https://places.googleapis.com/v1/places:searchText',
      {
        textQuery: params.query,
        languageCode: params.language || 'es',
        regionCode: 'co',
        maxResultCount: 5,
        ...(params.location ? {
          locationBias: {
            circle: {
              center: { 
                latitude: parseFloat(params.location.split(',')[0]),
                longitude: parseFloat(params.location.split(',')[1])
              },
              radius: Math.min(parseFloat(params.radius || 50000), 50000)
            }
          }
        } : {})
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
          'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location'
        },
        timeout: 5000
      }
    );

    const items = (r.data.places || []).map(p => ({
      name: p.displayName?.text || '',
      address: p.formattedAddress || '',
      lat: p.location?.latitude || 0,
      lon: p.location?.longitude || 0,
      provider: 'google',
    }));
    
    fixMuniItems(items);
    const result = { items, provider: 'google' };
    // 🆕 Guardar en cache
    searchCache.set(cacheKey, { data: result, timestamp: Date.now() });
    markSearchDirty();
    
    console.log(`[SEARCH-GOOGLE] 🔍 "${q}" → ${items.length} resultados (cached)`);
    res.json(result);
  } catch (e) {
    console.error('[SEARCH-GOOGLE] Error:', e.message, e.response?.data);
    res.status(500).json({ items: [], error: e.message });
  }
});

app.get('/places', async (req, res) => {
  const { id, full } = req.query;
  if (id && String(full) === '1') {
    try {
      const ocmId = String(id).startsWith('ocm:') ? String(id).slice(4) : String(id);
      const url = 'https://api.openchargemap.io/v3/poi/';
      const params = {
        output: 'json',
        camelcase: true,
        include: 'connections',
        chargepointid: ocmId
      };
      const { data } = await axios.get(url, { params });
      const poi = Array.isArray(data) ? data[0] : data;
      if (!poi) return res.json({});
      const mapped = mapOcmPoiToOurFormat(poi);
      return res.json(mapped);
    } catch (e) {
      console.error('OCM detail error', e?.message);
      return res.status(500).json({ error: 'ocm-detail-failed' });
    }
  }

  try {
    if (!ok(MAPTILER_KEY) && !ok(HERE_API_KEY)) {
      return res.status(500).json({ error: 'lugares_fallados', detail: 'Faltan MAPTILER_KEY y/o HERE_API_KEY' });
    }

    const rawQ = String(req.query.q || '').trim();
    
    // Si no hay query, devolver lugares populares de Bogotá
    if (!rawQ) {
      return res.json({
        items: [
          { name: 'Centro Comercial Unicentro', lat: 4.7009, lon: -74.0431, address: 'Carrera 15 #124-30, Bogotá' },
          { name: 'Aeropuerto El Dorado', lat: 4.7016, lon: -74.1469, address: 'Av. El Dorado #103-8, Bogotá' },
          { name: 'Centro Andino', lat: 4.6668, lon: -74.0530, address: 'Carrera 11 #82-71, Bogotá' },
          { name: 'Parque de la 93', lat: 4.6762, lon: -74.0485, address: 'Calle 93A, Bogotá' },
          { name: 'Usaquén', lat: 4.6948, lon: -74.0311, address: 'Localidad de Usaquén' },
          { name: 'Salitre Plaza', lat: 4.6541, lon: -74.1036, address: 'Carrera 68C #24B-60, Bogotá' },
          { name: 'Centro Comercial Titán Plaza', lat: 4.6956, lon: -74.0871, address: 'Calle 80 #69A-50, Bogotá' },
        ],
        provider: 'suggestions'
      });
    }
    // ⚡ FILTRO DE LONGITUD MÍNIMA (reducción de costos Google API)
    if (rawQ.length < 4) {
      console.log(`[SEARCH] ⏭️  Query muy corta ignorada: "${rawQ}"`);
      return res.json({ items: [], provider: 'min_length' });
    }
    const atStr = String(req.query.at || '').trim(); // "lat,lon"
    const lang  = String(req.query.lang || 'es').slice(0,2);
    let limit   = Number(req.query.limit || 8);
    if (!Number.isFinite(limit) || limit<=0) limit = 8; if (limit>12) limit=12;
    
    // VERIFICAR CACHÉ ANTES DE BUSCAR
    const cacheKey = `${sKey(rawQ)}_${sLoc(atStr)}_${lang}_${limit}`;
    const cached = searchCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < SEARCH_CACHE_TTL) {
      console.log(`[SEARCH] ⚡ Cache HIT: "${rawQ}" (${cached.data.items?.length || 0} resultados)`);
      return res.json(cached.data);
    }
    
    console.log(`[SEARCH] 🔍 Buscando: "${rawQ}"`);
    const searchStart = Date.now();

    let atLat=null, atLon=null;
    if (atStr) {
      const [la, lo] = atStr.split(',').map(Number);
      if (Number.isFinite(la) && Number.isFinite(lo)) { atLat=la; atLon=lo; }
    }

    const norm = s => s
      .replace(/[.,]/g,' ')
      .replace(/\s+N[º°o\.]?\s*/ig,' # ')
      .replace(/\s*#\s*/g,' # ')
      .replace(/\s+/g,' ')
      .trim();

    const q = norm(rawQ);
    const looksConjunto = /^conj(?:unto)?\.?\s+/i.test(q);

    function expandQueries(q) {
      const qs = new Set(); const base = q;
      qs.add(base); qs.add(base.replace(/\s*#\s*/g,' # ')); qs.add(base.replace(/#/g,''));
      const m = base.match(/\b(calle|cra|carrera|cll|kr|av|avenida|diag|diagonal|transv|transversal)\s*([0-9a-z]+)\s*(?:#|\b)\s*([0-9a-z]+[-\s]?[0-9a-z]*)/i);
      if (m) { const via=m[1], a=m[2], b=m[3].replace(/\s+/g,'').toUpperCase(); qs.add(`${via} ${a.toUpperCase()} # ${b}`); }
      if (looksConjunto) {
        const tail = base.replace(/^conj(?:unto)?\.?\s+/i,'').trim();
        qs.add(`${tail} conjunto residencial`); qs.add(`conjunto residencial ${tail}`);
        qs.add(`${tail} unidad residencial`);  qs.add(`${tail} conjunto`); qs.add(tail);
      }
      return [...qs].filter(Boolean);
    }
    const queries = expandQueries(q);

    const results = [];

    /* ---------- MapTiler ---------- */
    // 🔧 Desactivado: devolvía calles cercanas al usuario en vez del destino
    // buscado (ver "mesitas del colegio", "silvania"), y hacía 4 consultas por
    // búsqueda. Google Places + Geocoding cubren los mismos casos mejor.
    if (false && ok(MAPTILER_KEY)) {
      const mtVariants = queries.slice(0, 4);
      for (const mtQ of mtVariants) {
        try {
          const params = {
            key: MAPTILER_KEY,
            limit,
            language: lang,
            country: 'CO',
            types: 'address,poi,place',
            fuzzyMatch: true,
            autocomplete: true,
          };
          if (atLat!=null && atLon!=null) {
            params.proximity = `${atLon},${atLat}`;
            params.bbox = bboxAround(atLat, atLon, 22);
          }
          const url = `https://api.maptiler.com/geocoding/${encodeURIComponent(mtQ)}.json`;
          const r = await axios.get(url, { params, timeout: 10000 });
          const feats = Array.isArray(r.data?.features) ? r.data.features : [];
          feats.forEach(f => {
            const type = (Array.isArray(f.place_type) && f.place_type[0]) || f.properties?.type || f.layer || '';
            const lat = f.center ? f.center[1] : f.geometry?.coordinates?.[1];
            const lon = f.center ? f.center[0] : f.geometry?.coordinates?.[0];
            const full = f.place_name || f.properties?.label || '';
            const street = f.properties?.street || '';
            const house  = f.address || f.properties?.housenumber || (f.text && /^\d/.test(f.text) ? f.text : '');
            const name = (type.includes('address'))
              ? composeAddressName({ street, house, fullLabel: full })
              : (f.properties?.name || f.text || full || street);
            const road = street || extractRoadFromLabel(full);
            if (Number.isFinite(lat) && Number.isFinite(lon) && (name||full)) {
              results.push({
                type: type.includes('address') ? 'address' : (type || 'place'),
                name, address: full || name, lat:Number(lat), lon:Number(lon),
                provider:'maptiler', road, locality:''
              });
            }
          });
          if (results.length >= limit*1.2) break;
        } catch {}
      }
    }

    /* ---------- Google Geocoding (for Colombian addresses with #) ---------- */
    const looksLikeAddress = /#/.test(q) || 
      /\b(calle|cll|carrera|cra|kr|diagonal|diag|transversal|tv|avenida|av)\s*\d+\s+\d/i.test(q);
    const hasExactAddress = /#/.test(q); // Has # = exact address like "cra 22 # 51-38"
    
    if (ok(GOOGLE_MAPS_API_KEY) && looksLikeAddress) {
      try {
        const r = await geoGet('https://maps.googleapis.com/maps/api/geocode/json', {
          params: {
            address: q + ', Colombia',
            key: GOOGLE_MAPS_API_KEY,
            language: lang || 'es',
            region: 'co',
            components: 'country:CO',
          },
          timeout: 4000,
        });
        const geocodeItems = [];
        (r.data.results || []).forEach(result => {
          const loc = result.geometry?.location;
          if (!loc) return;
          const lat = loc.lat, lon = loc.lng;
          const name = result.formatted_address || '';
          const comps = result.address_components || [];
          const route = comps.find(c => c.types?.includes('route'));
          const localityComp = comps.find(c => c.types?.includes('locality'));
          const road = route?.long_name || extractRoadFromLabel(name);
          const locality = localityComp?.long_name || '';
          if (Number.isFinite(lat) && Number.isFinite(lon) && name) {
            const item = { type: 'address', name, address: name, lat, lon, provider: 'google-geocode', road, locality };
            results.push(item);
            geocodeItems.push(item);
          }
        });
        console.log(`[SEARCH] 🔍 Google Geocoding: ${geocodeItems.length} resultados`);
        
        // 🔧 FIX: Si es dirección exacta con #, devolver SOLO geocode results inmediatamente
        if (hasExactAddress && geocodeItems.length > 0) {
          const result = { items: geocodeItems.slice(0, limit), provider: 'google-geocode' };
          searchCache.set(cacheKey, { data: result, timestamp: Date.now() });
          markSearchDirty();
          const elapsed = Date.now() - searchStart;
          console.log(`[SEARCH] ✅ ${geocodeItems.length} resultados geocode directo en ${elapsed}ms para "${rawQ}"`);
          return res.json(result);
        }
      } catch (e) {
        console.error('[SEARCH] ⚠️ Google Geocoding error:', e.message);
      }
    }

    /* ---------- Google Places (Text Search classic) — skip for addresses with # ---------- */
    if (ok(GOOGLE_MAPS_API_KEY) && !/#/.test(q)) {
      try {
        const params = {
          query: q,
          key: GOOGLE_MAPS_API_KEY,
          language: lang || 'es',
          region: 'co',
        };
        if (atLat != null && atLon != null) {
          params.location = `${atLat},${atLon}`;
          params.radius = 50000;
        }
        const r = await axios.post(
          'https://places.googleapis.com/v1/places:searchText',
          {
            textQuery: params.query,
            languageCode: params.language || 'es',
            regionCode: 'co',
            maxResultCount: 5,
            ...(atLat != null && atLon != null ? {
              locationBias: {
                circle: {
                  center: { latitude: atLat, longitude: atLon },
                  radius: 50000
                }
              }
            } : {})
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': GOOGLE_MAPS_API_KEY,
              'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location,places.types'
            },
            timeout: 5000
          }
        );
        const places = r.data.places || [];
        places.forEach(p => {
          if (!p.location) return;
          const lat = p.location.latitude, lon = p.location.longitude;
          const name = p.displayName?.text || '';
          const addr = p.formattedAddress || name;
          const types = p.types || [];
          const isAddress = types.includes('street_address') || types.includes('premise') || types.includes('subpremise');
          const mappedType = isAddress ? 'address' : 'poi';
          const road = extractRoadFromLabel(addr);
          const locality = '';
          if (Number.isFinite(lat) && Number.isFinite(lon) && name) {
            results.push({ type: mappedType, name, address: addr, lat, lon, provider: 'google', road, locality });
          }
        });
        console.log(`[SEARCH] 🔍 Google Places: ${places.length} resultados`);
      } catch (e) {
        console.error('[SEARCH] ⚠️ Google Places error:', e.message);
      }
    }

        /* ---------- Geocoding de respaldo: Places no indexa municipios ----------
       "mesitas del colegio", "la vega", "carmen de apicalá" no son POIs, así que
       Places devuelve 0. Geocoding sí los resuelve y cuesta menos. */
    const googleResults = results.filter(r => r.provider === 'google').length;
    // Municipios del DANE: resolver gratis antes de pedir Geocoding
    let localMuni = 0;
    if (!looksLikeAddress && googleResults < 2) {
      for (const m of matchMunicipios(q, 3)) {
        const label = m.n + ', ' + m.d;
        results.push({ type: 'place', name: label, address: label, lat: m.lat, lon: m.lon, provider: 'dane', road: '', locality: m.n });
        localMuni++;
      }
      if (localMuni) console.log('[SEARCH] Municipios DANE: ' + localMuni + ' (sin Geocoding)');
    }
    if (ok(GOOGLE_MAPS_API_KEY) && !looksLikeAddress && googleResults < 2 && localMuni === 0) {
      try {
        const r = await geoGet('https://maps.googleapis.com/maps/api/geocode/json', {
          params: {
            address: q + ', Colombia',
            key: GOOGLE_MAPS_API_KEY,
            language: lang || 'es',
            region: 'co',
            components: 'country:CO',
          },
          timeout: 4000,
        });
        let added = 0;
        (r.data.results || []).forEach(result => {
          const loc = result.geometry?.location;
          if (!loc) return;
          const lat = loc.lat, lon = loc.lng;
          const name = result.formatted_address || '';
          const comps = result.address_components || [];
          const route = comps.find(c => c.types?.includes('route'));
          const localityComp = comps.find(c => c.types?.includes('locality'));
          const road = route?.long_name || extractRoadFromLabel(name);
          const locality = localityComp?.long_name || '';
          console.log(`[GEO-DEBUG] "${name}" types=[${(result.types||[]).join(',')}] loc_type=${result.geometry?.location_type}`);
          if (Number.isFinite(lat) && Number.isFinite(lon) && name) {
            results.push({ type: 'place', name, address: name, lat, lon, provider: 'google-geocode', road, locality });
            added++;
          }
        });
        console.log(`[SEARCH] 🔍 Geocoding respaldo: ${added} resultados`);
      } catch (e) {
        console.error('[SEARCH] ⚠️ Geocoding respaldo error:', e.message);
      }
    }

    /* ---------- Nominatim ---------- */
    try {
      const looksConjunto = /^conj(?:unto)?\.?\s+/i.test(String(req.query.q||''));
      const qN = looksConjunto ? queries.slice(0,4) : queries.slice(0,2);
      for (const qv of qN) {
        const params = {
          q: qv, format: 'jsonv2', addressdetails: 1,
          limit: Math.min(limit, 10), 'accept-language': lang, countrycodes: 'co'
        };
        // 🔧 Sin bounded: el viewbox queda como preferencia, no como filtro duro.
        // Antes, un municipio a 50km (Silvania) caía fuera de la caja de 18km y
        // Nominatim solo devolvía tramos de vía cercanos.
        if (atLat!=null && atLon!=null) { params.viewbox = bboxAround(atLat,atLon,18); }
        const r = await axios.get('https://nominatim.openstreetmap.org/search', {
          params, headers: { 'User-Agent': 'ev-backend/1.0 (places)' }, timeout: 9000
        });
        (Array.isArray(r.data)? r.data: []).forEach(e => {
          const lat = Number(e.lat), lon = Number(e.lon);
          const label = e.display_name || qv;
          const road  = e.address?.road || e.address?.pedestrian || e.address?.footway || extractRoadFromLabel(label);
          const house = e.address?.house_number || '';
          const composed = composeAddressName({ street: road, house, fullLabel: label });
          const name = (e.type==='house' || e.addresstype==='house' || e.type==='building')
            ? (composed || label.split(',')[0])
            : (e.namedetails?.name || e.namedetails?.['name:es'] || label.split(',')[0]);
          const locality = pickLocalityFrom(e.address || {});
          if (Number.isFinite(lat) && Number.isFinite(lon) && (name||label)) {
            results.push({
              type: (e.type==='house' || e.addresstype==='house') ? 'address' : 'place',
              name: name || label, address: label, lat, lon,
              provider: 'nominatim', road, locality
            });
          }
        });
        if (results.length >= limit*1.5) break;
      }
    } catch {}

    // ==== dedupe + ranking ====
    function dedupePlaces(list) {
      const byKey = new Map();
      for (const it of list) {
        const key = `${(it.name||'').toLowerCase()}|${Math.round(it.lat*1e5)}|${Math.round(it.lon*1e5)}`;
        if (!byKey.has(key)) byKey.set(key, it);
      }
      return [...byKey.values()];
    }
    const escapeRegex = s => String(s||'').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    let items = dedupePlaces(results);
    const cleanAll = s => String(s||'').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu,'');
    const tokensAll = cleanAll(q).split(/\s+/).filter(Boolean);
    const exactToken = tokensAll.length === 1 ? tokensAll[0] : null;

    let farExactExists = false;
    if (atLat!=null && atLon!=null && exactToken) {
      const rx = new RegExp(`\\b${escapeRegex(exactToken)}\\b`, 'i');
      farExactExists = items.some(it => {
        const hay = cleanAll((it.name||'') + ' ' + (it.address||''));
        const km = havKm(atLat, atLon, it.lat, it.lon);
        return rx.test(hay) && km > 120;
      });
    }

    items = items.map(it => {
      let score = 0;
      if (it.type === 'address') score += 50;
      else if (it.type === 'city') score += 48;
      else score += 20;

      let km = null;
      if (atLat!=null && atLon!=null) {
        km = havKm(atLat, atLon, it.lat, it.lon);
        score += Math.max(0, 30 - Math.min(30, km));
      }

      // 🔧 FIX: Google Geocode results go to TOP for address queries with #
      if (/google-geocode/.test(it.provider) && looksLikeAddress) score += 200;
      if (/conjunto|residencial|torre|edificio|bloque/i.test(it.name)) score += 6;

      const hay = cleanAll((it.name||'') + ' ' + (it.address||''));
      const allTokensInside = tokensAll.every(t => hay.includes(t));
      const someTokensInside = tokensAll.some(t => hay.includes(t));
      if (allTokensInside) score += 25; else if (someTokensInside) score += 10;

      if (exactToken) {
        const rx = new RegExp(`\\b${escapeRegex(exactToken)}\\b`);
        if (rx.test(cleanAll(it.name||'')) || rx.test(cleanAll(it.address||''))) {
          score += (it.type === 'city') ? 60 : 45;
        }
      }

      if (farExactExists && km !== null && km < 60) score -= 40;

      return { ...it, _score: score };
    }).sort((a,b) => b._score - a._score);

    items = items.slice(0, limit);
    
    // 🔧 FIX: For address queries, force Google Geocode results to top
    if (looksLikeAddress) {
      const geocodeResults = items.filter(it => it.provider === 'google-geocode');
      const otherResults = items.filter(it => it.provider !== 'google-geocode');
      console.log(`[SEARCH] 📊 looksLikeAddress=true, geocode=${geocodeResults.length}, other=${otherResults.length}`);
      if (geocodeResults.length > 0) {
        console.log(`[SEARCH] 📊 Geocode top: ${geocodeResults[0].name} (score: ${geocodeResults[0]._score})`);
      }
      items = [...geocodeResults, ...otherResults].slice(0, limit);
    }

    // Reverse Geocode Google (top-8) para completar road/locality
    async function fillRoadViaReverse(list) {
      if (!GOOGLE_MAPS_API_KEY) return list;
      // Municipio gratis con el DANE; a Google solo la calle del primer resultado
      for (const it of list) {
        if (!it.locality && Number.isFinite(it.lat) && Number.isFinite(it.lon)) {
          const m = nearestMunicipio(it.lat, it.lon, 20);
          if (m) it.locality = m.n;
        }
      }
      const top = list.slice(0, 1);
      await Promise.all(top.map(async it => {
        if (it.road && it.locality) return;
        // Cache key: coords redondeadas a ~10m
        const cacheKey = `${it.lat.toFixed(4)},${it.lon.toFixed(4)}`;
        const cached = reverseGeocodeCache.get(cacheKey);
        // 💰 Sin TTL: la dirección de una coordenada NO cambia
        if (cached) {
          it.road = it.road || cached.road;
          it.locality = it.locality || cached.locality;
          return;
        }
        try {
          const r = await geoGet('https://maps.googleapis.com/maps/api/geocode/json', {
            params: { latlng: `${it.lat},${it.lon}`, key: GOOGLE_MAPS_API_KEY, language: 'es', result_type: 'street_address|route|locality' },
            timeout: 1500
          });
          const result = r.data?.results?.[0];
          if (result) {
            const comps = result.address_components || [];
            const route = comps.find(c => c.types?.includes('route'));
            const locality = comps.find(c => c.types?.includes('locality') || c.types?.includes('administrative_area_level_2'));
            it.road = it.road || route?.long_name || extractRoadFromLabel(result.formatted_address || '');
            it.locality = it.locality || locality?.long_name || '';
            // Guardar en cache permanente
            reverseGeocodeCache.set(cacheKey, { 
              road: it.road, 
              locality: it.locality, 
              timestamp: Date.now() 
            });
            markRevGeoDirty();
          }
        } catch {}
      }));
      return list;
    }
    items = await fillRoadViaReverse(items);

    items = items.map(({ _score, ...rest }) => rest);

    const result = { items, provider: 'google+mt+nomi+overpass' };
    searchCache.set(cacheKey, {
      data: result,
      timestamp: Date.now()
    });
    markSearchDirty();
    
    const elapsed = Date.now() - searchStart;
    console.log(`[SEARCH] ✅ ${items.length} resultados en ${elapsed}ms para "${rawQ}"`);

    return res.json(result);
  } catch (err) {
    const status = Number(err?.response?.status) || 500;
    const body   = err?.response?.data || String(err?.message || err);
    res.status(status).json({ error: 'lugares_fallados', detail: body });
  }
});

/* ==================== TRAFFIC (HERE Incidents 6.3) ==================== */
const trafficCache = new Map(); // key -> { ts, payload }
const inflight     = new Map(); // key -> Promise

// ==================== TRÁFICO EN TIEMPO REAL ====================

/**
 * Obtener datos de flujo de tráfico (Traffic Flow) usando HERE Traffic API v7
 * Devuelve líneas de tráfico coloreadas según velocidad (estilo Waze)
 * Query params:
 *   - lat: Latitud central
 *   - lng: Longitud central
 *   - radius: Radio en km (default: 10)
 */
app.get('/traffic-flow', async (req, res) => {
  // TEMPORALMENTE DESHABILITADO - Traffic API da 401
  // Retornar datos vacíos para que la app no crashee
  console.log('[TRAFFIC-FLOW] ⚠️  Temporalmente deshabilitado - retornando datos vacíos');
  return res.json({ segments: [] });
  
  /* CÓDIGO ORIGINAL COMENTADO TEMPORALMENTE
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const radius = parseFloat(req.query.radius || 10); // km - reducido para mejor rendimiento
    
    if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
      console.log('[TRAFFIC-FLOW] ❌ Parámetros inválidos:', { lat, lng });
      return res.status(400).json({
        error: 'invalid_params',
        detail: 'Se requieren lat y lng válidos'
      });
    }
    
    if (!HERE_API_KEY) {
      console.log('[TRAFFIC-FLOW] ❌ HERE_API_KEY no configurada');
      return res.status(500).json({ error: 'api_key_missing', detail: 'HERE_API_KEY no configurada' });
    }
    
    console.log(`[TRAFFIC-FLOW] 🚦 Consultando flujo en (${lat}, ${lng}) radio ${radius}km`);
    
    // Calcular bbox
    const latDelta = radius / 111;
    const lngDelta = radius / (111 * Math.cos(lat * Math.PI / 180));
    
    const south = lat - latDelta;
    const north = lat + latDelta;
    const west = lng - lngDelta;
    const east = lng + lngDelta;
    
    console.log(`[TRAFFIC-FLOW] 📍 BBOX: [${west.toFixed(3)}, ${south.toFixed(3)}, ${east.toFixed(3)}, ${north.toFixed(3)}]`);
    
    // HERE Traffic Flow API v7
    const url = 'https://data.traffic.hereapi.com/v7/flow';
    const params = {
      in: `bbox:${west},${south},${east},${north}`,
      locationReferencing: 'shape',
      apiKey: HERE_API_KEY
    };
    
    console.log(`[TRAFFIC-FLOW] 🌐 Llamando HERE Flow API...`);
    
    let response;
    try {
      response = await axios.get(url, { 
        params,
        timeout: 15000 
      });
    } catch (axiosError) {
      console.log(`[TRAFFIC-FLOW] ❌ Error de Axios:`, axiosError.message);
      if (axiosError.response) {
        console.log(`[TRAFFIC-FLOW] ❌ HERE respondió: ${axiosError.response.status}`);
        return res.status(axiosError.response.status).json({ 
          error: 'traffic_api_failed', 
          detail: `HERE API: ${axiosError.response.status}`
        });
      }
      return res.status(503).json({ 
        error: 'traffic_api_unavailable', 
        detail: 'No se pudo conectar con HERE Traffic API'
      });
    }
    
    const data = response.data;
    const results = data.results || [];
    
    console.log(`[TRAFFIC-FLOW] ✅ Segmentos recibidos: ${results.length}`);
    
    // Transformar a formato simplificado para el mapa
    const segments = results.map(item => {
      const location = item.location || {};
      const shape = location.shape || {};
      const links = shape.links || [];
      
      if (links.length === 0) return null;
      
      const link = links[0];
      const points = link.points || [];
      
      if (points.length < 2) return null;
      
      // Convertir puntos a formato [lng, lat]
      const coordinates = points.map(p => [p.lng, p.lat]);
      
      // Obtener datos de velocidad
      const currentFlow = item.currentFlow || {};
      const speed = currentFlow.speed || 0;
      const freeFlow = currentFlow.freeFlow || speed;
      const jamFactor = currentFlow.jamFactor || 0; // 0-10 (0=libre, 10=atasco total)
      const confidence = currentFlow.confidence || 0.5;
      
      // Clasificar tráfico según jamFactor
      // Solo mostrar amarillo (medio) y rojo (denso)
      // Omitir verde (fluido) para no saturar el mapa
      let trafficLevel = null;
      let color = null;
      
      if (jamFactor >= 7) {
        trafficLevel = 'heavy';
        color = '#FF0000'; // Rojo
      } else if (jamFactor >= 4) {
        trafficLevel = 'moderate';
        color = '#FFA500'; // Naranja/Amarillo
      } else {
        // Tráfico fluido - no mostrar
        return null;
      }
      
      return {
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: coordinates
        },
        properties: {
          speed: Math.round(speed),
          freeFlow: Math.round(freeFlow),
          jamFactor: jamFactor,
          trafficLevel: trafficLevel,
          color: color,
          confidence: confidence
        }
      };
    }).filter(s => s !== null);
    
    console.log(`[TRAFFIC-FLOW] 📋 Segmentos procesados: ${segments.length}`);
    
    // Estadísticas (solo medio y denso)
    const stats = {
      total: segments.length,
      moderate: segments.filter(s => s.properties.trafficLevel === 'moderate').length,
      heavy: segments.filter(s => s.properties.trafficLevel === 'heavy').length
    };
    
    console.log(`[TRAFFIC-FLOW] 📊 Stats: Medio=${stats.moderate}, Denso=${stats.heavy}`);
    
    res.json({
      type: 'FeatureCollection',
      features: segments,
      stats: stats,
      source: 'HERE Traffic Flow API v7',
      area: { lat, lng, radius }
    });
    
  } catch (error) {
    console.error('[TRAFFIC-FLOW] ❌ Error inesperado:', error);
    console.error('[TRAFFIC-FLOW] ❌ Stack:', error.stack);
    res.status(500).json({ 
      error: 'traffic_failed', 
      detail: error.message 
    });
  }
  */ // FIN CÓDIGO COMENTADO TEMPORALMENTE
});

/**
 * Obtener incidentes de tráfico usando HERE Traffic API v7
 * Query params:
 *   - lat: Latitud central
 *   - lng: Longitud central
 *   - radius: Radio en km (default: 50)
 */
app.get('/traffic-reports', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    const radius = parseFloat(req.query.radius || 50); // km
    
    if (!lat || !lng || isNaN(lat) || isNaN(lng)) {
      console.log('[TRAFFIC] ❌ Parámetros inválidos:', { lat, lng });
      return res.status(400).json({
        error: 'invalid_params',
        detail: 'Se requieren lat y lng válidos'
      });
    }
    
    if (!HERE_API_KEY) {
      console.log('[TRAFFIC] ❌ HERE_API_KEY no configurada');
      return res.status(500).json({ error: 'api_key_missing', detail: 'HERE_API_KEY no configurada' });
    }
    
    console.log(`[TRAFFIC] 🚦 Consultando incidentes en (${lat}, ${lng}) radio ${radius}km`);
    
    // Calcular bbox aproximado desde el punto central
    // 1 grado de latitud ≈ 111 km
    // 1 grado de longitud ≈ 111 km * cos(lat)
    const latDelta = radius / 111;
    const lngDelta = radius / (111 * Math.cos(lat * Math.PI / 180));
    
    const south = lat - latDelta;
    const north = lat + latDelta;
    const west = lng - lngDelta;
    const east = lng + lngDelta;
    
    console.log(`[TRAFFIC] 📍 BBOX calculado: [${west.toFixed(3)}, ${south.toFixed(3)}, ${east.toFixed(3)}, ${north.toFixed(3)}]`);
    
    // HERE Traffic Incidents API v7
    const url = 'https://data.traffic.hereapi.com/v7/incidents';
    const params = {
      in: `bbox:${west},${south},${east},${north}`,
      locationReferencing: 'shape',
      lang: 'es-CO', // Español Colombia (BCP47)
      apiKey: HERE_API_KEY
    };
    
    console.log(`[TRAFFIC] 🌐 URL: ${url}`);
    console.log(`[TRAFFIC] 📋 Params:`, JSON.stringify(params, null, 2));
    
    let response;
    try {
      response = await axios.get(url, { 
        params,
        timeout: 10000 
      });
    } catch (axiosError) {
      console.log(`[TRAFFIC] ❌ Error de Axios:`, axiosError.message);
      if (axiosError.response) {
        console.log(`[TRAFFIC] ❌ HERE respondió: ${axiosError.response.status}`);
        console.log(`[TRAFFIC] ❌ Datos:`, JSON.stringify(axiosError.response.data, null, 2));
        
        // Si HERE devuelve 401, probablemente la key es inválida o no tiene permisos
        if (axiosError.response.status === 401) {
          return res.status(500).json({ 
            error: 'traffic_api_unauthorized', 
            detail: 'La API key de HERE no tiene permisos para Traffic API'
          });
        }
        
        return res.status(axiosError.response.status).json({ 
          error: 'traffic_api_failed', 
          detail: `HERE API: ${axiosError.response.status}`,
          message: axiosError.response.data?.message || 'Error desconocido'
        });
      }
      
      // Error de red o timeout
      console.log(`[TRAFFIC] ❌ Error de red/timeout:`, axiosError.code);
      return res.status(503).json({ 
        error: 'traffic_api_unavailable', 
        detail: 'No se pudo conectar con HERE Traffic API',
        code: axiosError.code
      });
    }
    
    const data = response.data;
    const incidents = data.results || [];
    
    console.log(`[TRAFFIC] ✅ Respuesta exitosa de HERE`);
    console.log(`[TRAFFIC] 📊 Incidentes recibidos: ${incidents.length}`);
    
    // Transformar incidentes de HERE al formato de la app
    const reports = incidents.map(incident => {
      const location = incident.location?.shape?.links?.[0];
      const coords = location?.points?.[0];
      
      if (!coords) {
        console.log('[TRAFFIC] ⚠️  Incidente sin coordenadas, saltando...');
        return null;
      }
      
      // Mapear tipos de HERE a tipos de la app
      let type = 'other';
      const incidentType = (incident.incidentDetails?.type || '').toLowerCase();
      
      if (incidentType.includes('accident')) type = 'accident';
      else if (incidentType.includes('construction')) type = 'roadwork';
      else if (incidentType.includes('congestion') || incidentType.includes('traffic')) type = 'trafficHeavy';
      else if (incidentType.includes('road_closure') || incidentType.includes('closure')) type = 'hazard';
      else if (incidentType.includes('weather')) type = 'hazard';
      
      console.log(`[TRAFFIC] 📍 Incidente: ${incident.incidentDetails?.type} -> ${type} en (${coords.lat}, ${coords.lng})`);
      
      // Calcular tiempo de expiración (default 2 horas si no viene)
      const now = new Date();
      const endTime = incident.incidentDetails?.endTime 
        ? new Date(incident.incidentDetails.endTime)
        : new Date(now.getTime() + 2 * 60 * 60 * 1000);
      
      return {
        id: incident.incidentDetails?.id || `here_${Math.random().toString(36).substr(2, 9)}`,
        type: type,
        lat: coords.lat,
        lng: coords.lng,
        description: incident.incidentDetails?.description?.value || 'Incidente reportado',
        timestamp: incident.incidentDetails?.startTime || now.toISOString(),
        expiresAt: endTime.toISOString(),
        source: 'HERE',
        severity: incident.incidentDetails?.criticality || 'MINOR'
      };
    }).filter(r => r !== null);
    
    console.log(`[TRAFFIC] 📋 Reportes transformados: ${reports.length}`);
    
    res.json({
      reports: reports,
      count: reports.length,
      source: 'HERE Traffic API v7',
      area: { lat, lng, radius }
    });
    
  } catch (error) {
    console.error('[TRAFFIC] ❌ Error inesperado:', error);
    console.error('[TRAFFIC] ❌ Stack:', error.stack);
    res.status(500).json({ 
      error: 'traffic_failed', 
      detail: error.message 
    });
  }
});

// Endpoint legacy (mantener por compatibilidad)
app.get('/traffic', async (req, res) => {
  try {
    let { bbox, west, south, east, north, mode } = req.query;

    // permitir ambas formas: bbox=w,s,e,n o west/south/east/north
    if (!bbox && (west && south && east && north)) {
      bbox = [west, south, east, north].join(',');
    }

    if (!bbox) {
      return res.status(400).json({
        error: 'bbox_required',
        detail: 'Usar bbox=w,s,e,n'
      });
    }

    mode = (mode === 'lonlat') ? 'lonlat' : 'latlon';

    // Redirigir al nuevo endpoint
    const [w, s, e, n] = bbox.split(',').map(parseFloat);
    const centerLat = (s + n) / 2;
    const centerLng = (w + e) / 2;
    const radius = Math.max(
      haversineDistance(centerLat, centerLng, s, centerLng),
      haversineDistance(centerLat, centerLng, centerLat, e)
    );
    
    return res.redirect(`/traffic-reports?lat=${centerLat}&lng=${centerLng}&radius=${radius}`);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'traffic_failed' });
  }
});

/* ====================== ROUTE (HERE v8) ====================== */

// ===== FUNCIONES DE ELEVACIÓN =====

// Samplear puntos de una ruta cada X metros
function sampleRoutePoints(coordinates, intervalMeters = 5000) {
  if (!coordinates || coordinates.length < 2) return [];
  
  // Sampling simple: tomar cada N puntos para obtener ~20-30 muestras
  const targetSamples = 25;
  const step = Math.max(1, Math.floor(coordinates.length / targetSamples));
  
  const sampled = [];
  
  // Incluir el primero
  sampled.push(coordinates[0]);
  
  // Tomar puntos intermedios
  for (let i = step; i < coordinates.length - 1; i += step) {
    sampled.push(coordinates[i]);
  }
  
  // Siempre incluir el último
  if (coordinates.length > 1) {
    sampled.push(coordinates[coordinates.length - 1]);
  }
  
  console.log(`[ELEVATION] 🎯 Sampleo: ${sampled.length} puntos de ${coordinates.length} (cada ${step} puntos)`);
  
  return sampled;
}

// Obtener elevaciones usando Mapbox Tilequery API
async function getElevationProfile(coordinates) {
  if (!coordinates || coordinates.length < 2) {
    console.log('[ELEVATION] Warning: Coordenadas insuficientes');
    return null;
  }
  const sampledPoints = sampleRoutePoints(coordinates, 5000);
  if (sampledPoints.length < 3) {
    console.log('[ELEVATION] Warning: Muy pocos puntos');
    return null;
  }
  const elevations = [];
  const batchSize = 300;
  for (let i = 0; i < sampledPoints.length; i += batchSize) {
    const batch = sampledPoints.slice(i, i + batchSize);
    try {
      const locations = batch.map(point => {
        const lat = point.lat || point[1];
        const lng = point.lng || point.lon || point[0];
        return `${lat},${lng}`;
      }).join('|');
      console.log(`[ELEVATION] Google Elevation API: ${batch.length} puntos (batch ${Math.floor(i/batchSize)+1})`);
      const response = await axios.get(
        'https://maps.googleapis.com/maps/api/elevation/json',
        { params: { locations, key: GOOGLE_MAPS_API_KEY }, timeout: 10000 }
      );
      if (response.data.status === 'OK') {
        const results = response.data.results || [];
        console.log(`[ELEVATION] Google: ${results.length} elevaciones OK`);
        results.forEach(r => elevations.push(r.elevation || 0));
      } else {
        console.error(`[ELEVATION] Google status: ${response.data.status} - fallback`);
        try {
          const fallbackLocs = batch.map(p => ({ latitude: p.lat || p[1], longitude: p.lng || p.lon || p[0] }));
          const fb = await axios.post('https://api.open-elevation.com/api/v1/lookup', { locations: fallbackLocs }, { timeout: 10000 });
          (fb.data.results || []).forEach(r => elevations.push(r.elevation || 0));
        } catch (_) { elevations.push(...new Array(batch.length).fill(0)); }
      }
    } catch (error) {
      console.error('[ELEVATION] Error:', error.message);
      elevations.push(...new Array(batch.length).fill(0));
    }
    if (i + batchSize < sampledPoints.length) await new Promise(r => setTimeout(r, 50));
  }
  console.log(`[ELEVATION] Total: ${elevations.length} elevaciones`);
  return elevations;
}

// Calcular impacto de elevación en el consumo
function calculateElevationImpact(elevations) {
  if (!elevations || elevations.length < 2) {
    return { totalClimb: 0, totalDescent: 0, batteryImpact: 0 };
  }
  
  let totalClimb = 0;
  let totalDescent = 0;
  
  for (let i = 1; i < elevations.length; i++) {
    const diff = elevations[i] - elevations[i - 1];
    
    if (diff > 0) {
      totalClimb += diff;
    } else if (diff < 0) {
      totalDescent += Math.abs(diff);
    }
  }
  
  // Fórmula de impacto en batería:
  // Basado en datos reales de EVs en Colombia (Melgar-Bogotá, etc)
  // - Subida: 1.8% de batería por cada 100 metros (0.018% por metro)
  // - Bajada: 1.2% recuperado por cada 100 metros con regenerativo (0.012% por metro)
  const climbPenalty = totalClimb * 0.018;  // 1.8% por cada 100m de subida
  const descentBonus = totalDescent * 0.012; // 1.2% recuperado por cada 100m de bajada
  
  const batteryImpact = climbPenalty - descentBonus;
  
  return {
    totalClimb: Math.round(totalClimb),
    totalDescent: Math.round(totalDescent),
    batteryImpact: Math.round(batteryImpact * 1000) / 1000 // 3 decimales
  };
}

// ==================== ENDPOINT /route CON GOOGLE MAPS + HERE FALLBACK ====================
// Correccion de tuneles: Google Elevation da la altura del terreno, no la de la via.
// Firma de tunel: tramo casi recto donde el terreno sube muy por encima de la linea
// entre sus extremos, con pendientes imposibles para una carretera.
// Tope de waypoints: Google cobra Directions ADVANCED con mas de 10.
// Protege los puntos que son cargadores y reparte los puntos de forma.
let _wpChargerPts = null;
function _loadWpChargerPts() {
  if (_wpChargerPts) return _wpChargerPts;
  _wpChargerPts = [];
  try {
    const f = path.join(__dirname, 'data', 'chargers_CO.json');
    const data = JSON.parse(fs.readFileSync(f, 'utf8'));
    const walk = (o, d) => {
      if (!o || d > 5) return;
      if (Array.isArray(o)) { for (const x of o) walk(x, d + 1); return; }
      if (typeof o !== 'object') return;
      const loc = o.location || {};
      const la = Number(o.lat ?? o.latitude ?? o.latitud ?? loc.lat);
      const lo = Number(o.lon ?? o.lng ?? o.longitude ?? o.longitud ?? loc.lon ?? loc.lng);
      if (Number.isFinite(la) && Number.isFinite(lo) && la !== 0) {
        _wpChargerPts.push([la, lo]);
        return;
      }
      for (const k of Object.keys(o)) walk(o[k], d + 1);
    };
    walk(data, 0);
  } catch (e) {
    console.log('[WAYPOINTS] No se pudieron leer cargadores:', e.message);
  }
  console.log('[WAYPOINTS] Cargadores para proteger: ' + _wpChargerPts.length);
  return _wpChargerPts;
}

function capWaypoints(wpStr, max = 10) {
  if (!wpStr) return wpStr;
  const list = String(wpStr).split('|').map(s => s.trim()).filter(Boolean);
  if (list.length <= max) return wpStr;
  const ch = _loadWpChargerPts();
  const prot = list.map(s => {
    const [la, lo] = s.replace(/^via:/, '').split(',').map(Number);
    if (!Number.isFinite(la) || !Number.isFinite(lo)) return true;
    return ch.some(c => haversineDistance(la, lo, c[0], c[1]) < 0.3);
  });
  const nProt = prot.filter(Boolean).length;
  if (nProt >= max) {
    console.log('[WAYPOINTS] ' + nProt + ' cargadores, no se recorta');
    return wpStr;
  }
  const shape = [];
  list.forEach((_, i) => { if (!prot[i]) shape.push(i); });
  const keepN = max - nProt;
  const keep = new Set();
  list.forEach((_, i) => { if (prot[i]) keep.add(i); });
  for (let k = 0; k < keepN; k++) {
    const j = Math.round((k + 0.5) * shape.length / keepN - 0.5);
    keep.add(shape[Math.min(shape.length - 1, Math.max(0, j))]);
  }
  const out = list.filter((_, i) => keep.has(i));
  console.log('[WAYPOINTS] Recortados ' + list.length + ' -> ' + out.length + ' (cargadores protegidos: ' + nProt + ')');
  return out.join('|');
}

// Municipios DANE en la busqueda: evitan llamadas a Google Geocoding
// Corrige municipios que Google ubica en el centro del territorio: usa la cabecera DANE
function _normTxt(t) { return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim(); }
function fixMuniItems(items) {
  if (!municipiosData.length || !Array.isArray(items)) return items;
  for (const it of items) {
    const n = _normTxt(it.name);
    if (!n) continue;
    const addr = _normTxt(it.address);
    const m = municipiosData.find(x => _normTxt(x.n) === n && (!addr || addr.includes(_normTxt(x.d))));
    if (!m) continue;
    const dKm = Math.hypot((it.lat - m.lat) * 111, (it.lon - m.lon) * 111 * Math.cos(m.lat * Math.PI / 180));
    if (dKm > 5) {
      console.log('[SEARCH-GOOGLE] Municipio corregido a cabecera DANE: ' + m.n + ' (' + dKm.toFixed(0) + ' km)');
      it.lat = m.lat; it.lon = m.lon;
    }
  }
  return items;
}

function matchMunicipios(q, max = 3) {
  if (!municipiosData.length) return [];
  const k = sKey(q).replace(/,.*$/, '').trim();
  if (k.length < 3) return [];
  const exact = [], pref = [];
  for (const m of municipiosData) {
    const n = sKey(m.n);
    if (n === k) exact.push(m);
    else if (k.length >= 4 && n.startsWith(k)) pref.push(m);
  }
  return exact.concat(pref).slice(0, max);
}

function nearestMunicipio(lat, lon, maxKm = 20) {
  let best = null, bd = Infinity;
  for (const m of municipiosData) {
    if (Math.abs(m.lat - lat) > 0.3 || Math.abs(m.lon - lon) > 0.3) continue;
    const d = haversineDistance(lat, lon, m.lat, m.lon);
    if (d < bd) { bd = d; best = m; }
  }
  return bd <= maxKm ? best : null;
}

// Premium: factor de consumo plano segun la velocidad de crucero elegida.
// Compara la velocidad del usuario con la normal de cada tramo (Google).
function cruiseSpeedFactor(steps, cruiseKmh, aeroShare = 0.5) {
  if (!cruiseKmh || !Array.isArray(steps) || !steps.length) return 1;
  const e = (v) => (1 - aeroShare) + aeroShare * Math.pow(v / 90, 2);
  // Que tan rapido va el usuario respecto a lo normal: 90 = normal
  const k = Math.min(1.25, Math.max(0.9, cruiseKmh / 90));
  let base = 0, mine = 0;
  for (const s of steps) {
    const dKm = (s.distance || s.length_m || 0) / 1000;
    const dur = s.duration || 0;
    if (dKm <= 0 || dur <= 0) continue;
    const vNorm = Math.min(130, Math.max(5, dKm / (dur / 3600)));
    // Solo en tramos rapidos: <50 km/h manda la via (curvas/ciudad), >80 aplica completo
    const w = Math.min(1, Math.max(0, (vNorm - 50) / 30));
    const vUser = vNorm + w * (Math.min(cruiseKmh, vNorm * k) - vNorm);
    base += dKm * e(vNorm);
    mine += dKm * e(vUser);
  }
  if (base <= 0) return 1;
  return Math.min(1.6, Math.max(0.75, mine / base));
}

function fixTunnelProfile(elevations, coords) {
  const n = Math.min(elevations.length, coords.length);
  const e = elevations.slice();
  if (n < 4) return { elevations: e, fixedCount: 0 };
  const d = [0];
  for (let k = 1; k < n; k++) {
    d.push(d[k - 1] + haversineDistance(coords[k - 1].lat, coords[k - 1].lon, coords[k].lat, coords[k].lon));
  }
  const cands = [];
  for (let i = 0; i < n - 2; i++) {
    for (let j = i + 2; j < n; j++) {
      const along = d[j] - d[i];
      if (along > 14) break;
      if (along < 1) continue;
      const chord = haversineDistance(coords[i].lat, coords[i].lon, coords[j].lat, coords[j].lon);
      if (chord <= 0 || along / chord > 1.06) continue;
      let maxEx = 0, kPeak = -1;
      for (let k = i + 1; k < j; k++) {
        const lin = e[i] + (e[j] - e[i]) * (d[k] - d[i]) / along;
        const ex = e[k] - lin;
        if (ex > maxEx) { maxEx = ex; kPeak = k; }
      }
      if (kPeak < 0 || maxEx < 100) continue;
      const dMin = Math.min(d[kPeak] - d[i], d[j] - d[kPeak]);
      if (dMin <= 0 || maxEx / (dMin * 1000) < 0.12) continue;
      cands.push({ i, j, maxEx });
    }
  }
  cands.sort((a, b) => (b.maxEx - a.maxEx) || ((b.j - b.i) - (a.j - a.i)));
  const used = [];
  let fixedCount = 0;
  for (const c of cands) {
    if (used.some(u => c.i < u.j && c.j > u.i)) continue;
    const along = d[c.j] - d[c.i];
    for (let k = c.i + 1; k < c.j; k++) {
      e[k] = e[c.i] + (e[c.j] - e[c.i]) * (d[k] - d[c.i]) / along;
    }
    used.push(c);
    fixedCount++;
    console.log(`[ELEVATION] 🚇 Túnel detectado: km ${d[c.i].toFixed(0)}-${d[c.j].toFixed(0)} (${along.toFixed(1)} km), terreno +${c.maxEx.toFixed(0)} m sobre la via -> corregido`);
  }
  return { elevations: e, fixedCount };
}

function applyTunnelFix(ed) {
  if (!ed || !Array.isArray(ed.elevations) || !Array.isArray(ed.coords)) return ed;
  const r = fixTunnelProfile(ed.elevations, ed.coords);
  if (!r.fixedCount) return ed;
  let gain = 0, loss = 0;
  for (let i = 1; i < r.elevations.length; i++) {
    const df = r.elevations[i] - r.elevations[i - 1];
    if (df > 0) gain += df; else loss -= df;
  }
  console.log(`[ELEVATION] 🚇 Perfil corregido: +${Math.round(gain)}m / -${Math.round(loss)}m (antes +${ed.gain_m}m / -${ed.loss_m}m)`);
  return { ...ed, elevations: r.elevations, gain_m: Math.round(gain), loss_m: Math.round(loss), tunnels_fixed: r.fixedCount };
}

app.get('/route', async (req, res) => {
  try {
    const origin = String(req.query.from || req.query.origin || '');
    const destination = String(req.query.to || req.query.destination || '');
    const waypoints = req.query.waypoints ? String(req.query.waypoints) : null;
    const waypointsStrict = req.query.waypoints_strict === 'true' || req.query.waypoints_strict === '1';
    const vehicleId = String(req.query.vehicle_id || 'generic');
    const passengers = parseInt(req.query.passengers) || 1; // 🆕 Número de pasajeros (1-5)
    // Premium: velocidad de crucero elegida (km/h)
    const cruiseRaw = parseInt(req.query.cruise);
    const isPrem = req.query.premium === '1';
    const cruiseKmh = (isPrem && cruiseRaw >= 60 && cruiseRaw <= 130) ? cruiseRaw : null;
    const acMode = (isPrem && (req.query.ac === 'on' || req.query.ac === 'off')) ? req.query.ac : null;
    let cachePax = cruiseKmh ? `${passengers}_v${cruiseKmh}` : passengers;
    if (acMode) cachePax = `${cachePax}_ac${acMode}`;
    const lang = String(req.query.lang || 'es-ES');
    const debug = req.query.debug != null;
    const provider = String(req.query.provider || 'auto'); // 'google', 'here', 'auto'
    // ⚡ LITE: verificaciones del planner — solo distancia/duración,
    // sin polyline/elevación/clima/consumo. La ruta FINAL del usuario
    // siempre va por el camino completo (sin lite).
    const lite = req.query.lite === '1' || req.query.lite === 'true';

    console.log('[ROUTE] 🚗 Calculando ruta:');
    console.log('[ROUTE]   Origen:', origin);
    console.log('[ROUTE]   Destino:', destination);
    console.log('[ROUTE]   Waypoints:', waypoints || 'ninguno');
    console.log('[ROUTE]   Provider:', provider);

    if (!origin || !destination) {
      return res.status(400).json({ 
        error: 'BadRequest', 
        detail: 'origin/from y destination/to son requeridos (lat,lon)' 
      });
    }

    // 🌎 Cobertura: Colombia, Ecuador y Perú (caja con margen). Evita gastar Google/HERE
    // en rutas imposibles (ej. GPS en Florida -> Bucaramanga = ZERO_RESULTS).
    const enCobertura = (s) => {
      const [la, lo] = String(s).split(',').map(Number);
      return Number.isFinite(la) && Number.isFinite(lo) && la >= -19 && la <= 13.5 && lo >= -82.5 && lo <= -66;
    };
    const fueraPts = [origin, destination, ...(waypoints ? waypoints.split('|') : [])].filter(p => !enCobertura(p));
    if (fueraPts.length) {
      console.log('[ROUTE] 🌎 Fuera de cobertura, no se consulta Google/HERE:', fueraPts.join(' | '));
      return res.status(422).json({
        error: 'OutOfCoverage',
        detail: 'El origen o destino está fuera de la cobertura de WATTGO EV (Colombia, Ecuador y Perú).',
      });
    }

    // Verificar caché
    const cached = getCachedRoute(origin, destination, waypoints, vehicleId + (req.query.recalc === '1' ? '__recalc' : ''), cachePax, waypointsStrict);
    if (cached) {
      console.log('[ROUTE] ⚡ Usando ruta cacheada');
      return res.json(cached);
    }

    // ⚡ LITE: cache propio (clave separada para nunca mezclar con respuestas completas)
    if (lite) {
      const cachedLite = getCachedRoute(origin, destination, waypoints, vehicleId + '__lite', cachePax, waypointsStrict);
      if (cachedLite) {
        console.log('[ROUTE] ⚡ Usando ruta LITE cacheada');
        return res.json(cachedLite);
      }
    }

    let routeData = null;
    let usedProvider = null;

    // Estrategia: Google primero, HERE como fallback
    const rk3 = (s) => String(s).split(',').map(v => Number(v).toFixed(3)).join(',');
    const rawKey = [rk3(origin), rk3(destination), waypoints || '', waypointsStrict ? 1 : 0, vehicleId,
      req.query.recalc === '1' ? 'r' : '', isPrem ? 'p' : '', lite ? 'l' : ''].join('|');
    const rawHit = RAW_ROUTE_CACHE.get(rawKey);
    if (rawHit && Date.now() - rawHit.ts < RAW_ROUTE_TTL) {
      routeData = structuredClone(rawHit.routeData);
      usedProvider = rawHit.provider;
      console.log('[ROUTE] Ruta base reutilizada sin Google (cambio de pasajeros/velocidad/A-C)');
    }
    if (!routeData && (provider === 'auto' || provider === 'google')) {
      if (GOOGLE_MAPS_API_KEY) {
        try {
          routeData = await calculateRouteGoogle(origin, destination, waypoints, vehicleId, waypointsStrict, lite || !(typeof req !== 'undefined' && req.query && req.query.premium === '1'));
          usedProvider = 'google';
          console.log('[ROUTE] ✅ Usando Google Maps');
        } catch (error) {
          console.error('[ROUTE] ⚠️ Google Maps falló:', error.message);
          if (provider === 'google') {
            return res.status(500).json({ 
              error: 'google_failed', 
              detail: error.message 
            });
          }
          // Continuar a HERE si provider='auto'
        }
      } else {
        console.log('[ROUTE] ⚠️ GOOGLE_MAPS_API_KEY no configurada');
      }
    }

    // Fallback a HERE si Google falló o no está disponible
    if (!routeData && (provider === 'auto' || provider === 'here')) {
      if (!HERE_API_KEY) {
        return res.status(500).json({ 
          error: 'no_provider', 
          detail: 'Ni Google Maps ni HERE API están configurados' 
        });
      }

      console.log('[ROUTE] 🔄 Usando HERE como fallback');
      
      try {
        const url = 'https://router.hereapi.com/v8/routes';
        const params = {
          transportMode: 'car',
          routingMode: 'fast',
          origin,
          destination,
          return: 'summary,polyline,actions,turnByTurnActions,instructions',
          spans: 'length',
          lang,
          apiKey: HERE_API_KEY
        };

        let viaString = '';
        if (waypoints) {
          const waypointsList = waypoints.split('|');
          // HERE v8: usar via sin passThrough para forzar que la ruta PASE por cada punto
          // passThrough=true puede causar que HERE ignore waypoints lejanos
          viaString = waypointsList.map(wp => {
            const trimmed = wp.trim();
            return `&via=${trimmed}`;
          }).join('');
          console.log('[ROUTE] 📍 Waypoints agregados:', waypointsList.length);
          console.log('[ROUTE] 📍 Waypoints coords:', waypointsList.map(wp => wp.trim()));
        }

        const queryString = new URLSearchParams(params).toString();
        const fullUrl = `${url}?${queryString}${viaString}`;
        console.log('[ROUTE] 🔗 HERE URL (sin apiKey):', fullUrl.replace(HERE_API_KEY, '***'));

        const r = await axios.get(fullUrl, { timeout: 30000 });
        const route = r.data?.routes?.[0];
        const sections = route?.sections || [];
        const sectionDistances = sections.map(s => (s.summary?.length/1000).toFixed(1) + 'km');
        const sectionTotal = sections.reduce((sum, s) => sum + (s.summary?.length || 0), 0);
        console.log('[ROUTE] 📦 HERE secciones:', sections.length, 'distancias:', sectionDistances, 'total:', (sectionTotal/1000).toFixed(1) + 'km');
        
        // Log de departure/arrival de cada sección para debug
        sections.forEach((s, i) => {
          const dep = s.departure?.place?.location || {};
          const arr = s.arrival?.place?.location || {};
          console.log(`[ROUTE]   Sección ${i}: ${dep.lat?.toFixed(3)},${dep.lng?.toFixed(3)} → ${arr.lat?.toFixed(3)},${arr.lng?.toFixed(3)} = ${((s.summary?.length||0)/1000).toFixed(1)}km`);
        });

        if (sections.length === 0) {
          return res.status(502).json({ 
            error: 'NoRoute', 
            detail: 'HERE no devolvió secciones' 
          });
        }

        // Procesar polyline
        let allPoints = [];
        let totalDistanceMeters = 0;
        let totalDurationSeconds = 0;

        for (let i = 0; i < sections.length; i++) {
          const section = sections[i];
          const rawPolyline = typeof section.polyline === 'string' ? section.polyline : null;

          if (rawPolyline) {
            try {
              const sectionPoints = decodeFlexToPoints(rawPolyline);
              if (allPoints.length > 0 && sectionPoints.length > 0) {
                sectionPoints.shift();
              }
              allPoints = allPoints.concat(sectionPoints);
            } catch (e) {
              console.log('[ROUTE] ⚠️ Error decodificando polyline de sección', i);
            }
          }

          const summary = section.summary || {};
          totalDistanceMeters += Number(summary.length) || 0;
          totalDurationSeconds += Number(summary.duration) || 0;
        }

        // Densificar
        const points = densifyRoute(allPoints, 40);
        console.log('[ROUTE] 🔢 Puntos originales:', allPoints.length, '→ Densificados:', points.length);

        // Procesar steps
        const steps = [];
        let currentOffset = 0;

        for (let i = 0; i < sections.length; i++) {
          const section = sections[i];
          const sectionActions = section.actions || [];

          for (const action of sectionActions) {
            const instruction = action.instruction || '';
            const lengthMeters = Number(action.length) || 0;

            if (!instruction && action.action === 'continue') continue;

            let text = instruction || '';
            if (!text && action.action) {
              const actionMap = {
                'depart': 'Inicia el viaje',
                'arrive': 'Llegaste a tu destino',
                'turn': action.direction ? `Gira a la ${action.direction}` : 'Gira',
                'fork': `Toma la ${action.direction === 'left' ? 'izquierda' : 'derecha'}`,
                'merge': 'Incorpórate',
                'roundabout': 'Toma la rotonda',
                'continue': 'Continúa'
              };
              text = actionMap[action.action] || action.action;
            }

            if (text) {
              steps.push({
                text: text,
                offset: Math.round(currentOffset),
                length_m: Math.round(lengthMeters)
              });
            }

            currentOffset += lengthMeters;
          }
        }

        console.log('[ROUTE] 📋 Steps generados:', steps.length);

        routeData = {
          points,
          steps,
          distanceMeters: totalDistanceMeters,
          durationSeconds: totalDurationSeconds,
          provider: 'here'
        };
        usedProvider = 'here';

      } catch (error) {
        console.error('[ROUTE] ❌ HERE también falló:', error.message);
        return res.status(500).json({ 
          error: 'all_providers_failed', 
          detail: 'Google y HERE fallaron' 
        });
      }
    }

    if (!routeData) {
      return res.status(500).json({ 
        error: 'no_route', 
        detail: 'No se pudo calcular la ruta' 
      });
    }

    // ⚡ LITE: responder aquí con solo distancia/duración. Se salta
    // elevación, clima, consumo y la polyline de ~28k puntos que el
    // planner descarta de todas formas.
    if (lite) {
      const liteDistanceKm = routeData.distanceMeters / 1000;
      const liteResponse = {
        lite: true,
        distance_km: liteDistanceKm,
        duration_sec: routeData.durationSeconds,
        duration_min: routeData.durationSeconds / 60,
        durationSeconds: routeData.durationSeconds,
        provider: usedProvider,
        waypoints_applied: !!waypoints,
      };
      setCachedRoute(origin, destination, waypoints, vehicleId + '__lite', cachePax, liteResponse, waypointsStrict);
      console.log(`[ROUTE] ⚡ LITE: ${liteDistanceKm.toFixed(1)} km (sin elevación/clima/consumo)`);
      return res.json(liteResponse);
    }

    // Obtener perfil de elevación (Google Elevation API)
    if (routeData && !(rawHit && Date.now() - rawHit.ts < RAW_ROUTE_TTL)) {
      RAW_ROUTE_CACHE.set(rawKey, { routeData: structuredClone(routeData), provider: usedProvider, ts: Date.now() });
      while (RAW_ROUTE_CACHE.size > 60) RAW_ROUTE_CACHE.delete(RAW_ROUTE_CACHE.keys().next().value);
    }
    let elevationData = null;
    
    // En recálculos el app descarta el consumo: no pedir elevación
    if (routeData.points.length > 0 && GOOGLE_MAPS_API_KEY && req.query.recalc !== '1') {
      try {
                // 💰 La altimetría no depende del vehículo, y el GPS exacto casi no se repite:
        // redondeando a 3 decimales (~100 m) y sin vehicleId el cache sí pega.
        const r3 = (s) => String(s || '').split('|').map(p => p.split(',').map(n => Number(n).toFixed(2)).join(',')).join('|');
        const cacheKey = `elev_${r3(origin)}_${r3(destination)}_${waypoints ? r3(waypoints) : 'direct'}`;
        const cached = elevationCache.get(cacheKey);

        // 💰 Sin TTL: la altimetría de una ruta NO cambia nunca — antes se
        // recompraba a Google cada 24h aunque la instancia siguiera viva.
        if (cached) {
          console.log(`[ELEVATION] ⚡ Cache HIT: ${origin} → ${destination}`);
          elevationData = { ...cached.data }; // copia: no pisar el consumo de otros usuarios
          elevationData = applyTunnelFix(elevationData);
        } else {
          console.log(`[ELEVATION] 🏔️  Obteniendo perfil con Google: ${origin} → ${destination}`);
          const startTime = Date.now();

          const coordinates = routeData.points.map(p => ({ lat: p.lat, lon: p.lng || p.lon }));
          console.log('[ELEVATION] 📐 Puntos totales de ruta para elevación:', coordinates.length, 'Primer punto:', JSON.stringify(coordinates[0]), 'Último:', JSON.stringify(coordinates[coordinates.length-1]));
          
          // Samplear puntos (máximo 512 para Google Elevation, usar ~200 para eficiencia)
          let sampledCoords = coordinates;
          if (coordinates.length > 200) {
            const step = Math.ceil(coordinates.length / 200);
            sampledCoords = coordinates.filter((_, i) => i % step === 0);
            // Siempre incluir el último punto
            if (sampledCoords[sampledCoords.length - 1] !== coordinates[coordinates.length - 1]) {
              sampledCoords.push(coordinates[coordinates.length - 1]);
            }
            console.log(`[ELEVATION] 🎯 Sampleo: ${sampledCoords.length} puntos de ${coordinates.length}`);
          }

          // Google Elevation acepta hasta 512 puntos por request
          // Dividir en chunks de 200 para estar seguro con el largo de URL
          const chunks = [];
          for (let i = 0; i < sampledCoords.length; i += 200) {
            chunks.push(sampledCoords.slice(i, i + 200));
          }

          const allElevations = [];
          for (const chunk of chunks) {
            const locations = chunk.map(c => `${c.lat},${c.lon}`).join('|');
            const elevUrl = `https://maps.googleapis.com/maps/api/elevation/json`;
            const elevResponse = await axios.get(elevUrl, { 
              params: {
                locations: locations,
                key: GOOGLE_MAPS_API_KEY
              },
              timeout: 15000 
            });
            
            if (elevResponse.data.status === 'OK' && Array.isArray(elevResponse.data.results)) {
              for (const result of elevResponse.data.results) {
                allElevations.push(result.elevation || 0);
              }
            } else {
              console.error('[ELEVATION] ❌ Google Elevation API error:', elevResponse.data.status);
              break;
            }
          }

          if (allElevations.length > 1) {
            const startElev = allElevations[0];
            const endElev = allElevations[allElevations.length - 1];

            const totalElevGain = allElevations.reduce((sum, e, i) => {
              if (i === 0) return 0;
              const diff = e - allElevations[i - 1];
              return diff > 0 ? sum + diff : sum;
            }, 0);

            const totalElevLoss = allElevations.reduce((sum, e, i) => {
              if (i === 0) return 0;
              const diff = e - allElevations[i - 1];
              return diff < 0 ? sum + Math.abs(diff) : sum;
            }, 0);

            elevationData = {
              elevations: allElevations,
              coords: sampledCoords.map(p => ({lat: p.lat, lon: p.lon})),
              start_elevation: Math.round(startElev),
              end_elevation: Math.round(endElev),
              gain_m: Math.round(totalElevGain),
              loss_m: Math.round(totalElevLoss),
              net_change: Math.round(endElev - startElev)
            };

            elevationData = applyTunnelFix(elevationData);
            elevationCache.set(cacheKey, {
              data: elevationData,
              timestamp: Date.now()
            }); 
            markElevDirty();

            console.log(`[ELEVATION] ✅ Perfil obtenido en ${Date.now() - startTime}ms`);
            console.log(`[ELEVATION]   Inicio: ${startElev.toFixed(0)}m → Fin: ${endElev.toFixed(0)}m`);
            console.log(`[ELEVATION]   Ascenso: +${totalElevGain.toFixed(0)}m, Descenso: -${totalElevLoss.toFixed(0)}m`);
            console.log(`[ELEVATION]   Cambio neto: ${(endElev - startElev).toFixed(0)}m`);
          }
        }
      } catch (error) {
        console.error('[ELEVATION] ❌ Error:', error.message);
      }
    } else {
      console.log('[ELEVATION] ⚠️ Sin GOOGLE_MAPS_API_KEY - sin cálculo de elevación');
    }

    // Calcular consumo estimado con altimetría real
    const profile = VEHICLE_PROFILES[vehicleId] || VEHICLE_PROFILES['generic'];
    const batteryKwh = profile.batteryKwh || 60;
    const baseConsumptionRate = profile.consumptionRate || 0.28;
    
    const distanceKm = routeData.distanceMeters / 1000;
    const avgSpeedKmh = (distanceKm / (routeData.durationSeconds / 3600));
    
    let adjustedConsumption = baseConsumptionRate;
    if (cruiseKmh) {
      adjustedConsumption *= cruiseSpeedFactor(routeData.steps, cruiseKmh);
    } else if (avgSpeedKmh < 30) adjustedConsumption *= 1.1;
    else if (avgSpeedKmh > 80) adjustedConsumption *= 1.15;

    // 🌤️ AJUSTE POR CLIMA — consultar OpenWeatherMap
    let weatherInfo = null;
    let acTempC = null;
    try {
      const [oLat, oLon] = origin.split(',').map(Number);
      const [dLat, dLon] = destination.split(',').map(Number);
      // Usar punto medio de la ruta para el clima
      const midLat = (oLat + dLat) / 2;
      const midLon = (oLon + dLon) / 2;
      const weather = await getWeatherAt(midLat, midLon);
      const wf = calculateWeatherFactor(weather, !!acMode);
      acTempC = (weather && weather.temp_c != null) ? weather.temp_c : null;
      adjustedConsumption *= wf.factor;
      weatherInfo = {
        temperature: weather?.temp_c,
        feels_like: weather?.feels_like_c,
        condition: weather?.condition,
        description: weather?.description,
        icon: weather?.icon,
        rain_mm: weather?.rain_mm,
        wind_speed: weather?.wind_speed_ms,
        factor: wf.factor,
        factor_details: wf.details,
      };
      console.log(`[WEATHER] 🌤️ Clima: ${weather?.temp_c}°C, ${weather?.description} | Factor: ${wf.factor}x (${wf.details})`);
    } catch (weatherErr) {
      console.error('[WEATHER] ⚠️ No se pudo obtener clima:', weatherErr.message);
    }
    
    let totalConsumptionPercent;
    
    if (elevationData && (elevationData.gain_m > 0 || elevationData.loss_m > 0)) {
      // 🏔️ CÁLCULO CON FÍSICA REAL DE ALTIMETRÍA
      const gainM = elevationData.gain_m || 0;
      const lossM = elevationData.loss_m || 0;
      const netChange = elevationData.net_change || 0;
      const totalVertical = gainM + lossM;
      
      if (totalVertical > 50) {
        // ====== MODELO FÍSICO BASADO EN ENERGÍA ======
        const vehicleBaseWeightKg = profile.weightKg || 1700;
        // 🆕 Sumar peso de pasajeros (75kg promedio por persona)
        const passengerWeightKg = passengers * 75;
        const vehicleWeightKg = vehicleBaseWeightKg + passengerWeightKg;
        const gravity = 9.81;
        
        console.log(`[CONSUMPTION]   Peso: ${vehicleBaseWeightKg}kg + ${passengers} pasajeros (${passengerWeightKg}kg) = ${vehicleWeightKg}kg`);
        
        // 1. DETECTAR TIPO DE VIAJE
        const isDownhillTrip = lossM > (gainM * 1.5); // Bajada neta significativa
        const isExtremeDownhill = lossM > (gainM * 2.5); // Bajada extrema (ej: Bogotá→Girardot, -2300m)
        const isUphillTrip = gainM > (lossM * 1.5); // Subida neta significativa
        const isExtremeUphill = gainM > (lossM * 2.5); // Subida extrema (ej: Girardot→Bogotá, +2300m)
        
        // 2. ENERGÍA POR RODAMIENTO (Consumo base en plano, incluye factor clima)
        const consumptionWhPerKm = (baseConsumptionRate / 100) * batteryKwh * 1000;
        
        // Rolling factor calibrado con datos reales MG4:
        // BAJADA: Bogotá→Girardot (5-12% real) → RF 0.75
        // SUBIDA: Girardot→Bogotá (57% real con 5 pax) → RF 0.70
        // MIXTO MONTAÑA: velocidad promedio baja (50-60km/h) → menos consumo aerodinámico
        const isMountainMixed = totalVertical > 2000 && !isExtremeDownhill && !isExtremeUphill;
        
        let rollingFactor = 1.0;
        if (isExtremeDownhill && (lossM - gainM) / Math.max(distanceKm, 1) >= 12) { // extrema solo si la pendiente es fuerte (no rutas largas con llano)
          rollingFactor = 0.75;
        } else if (isExtremeUphill && (gainM - lossM) / Math.max(distanceKm, 1) >= 12) {
          rollingFactor = profile.uphillRF || 0.70; // CAL Ora: 4 subidas Melgar-Bog +10%
        } else if (isDownhillTrip) {
          // 🔧 CAL: el descuento por bajada depende de qué tan pronunciada sea.
          // Melgar (26 m/km de bajada) → 0.85 funciona. Montería (3 m/km en 449km)
          // es casi plano y a 90-100 km/h el arrastre manda → cerca de 1.0.
          const dropPerKm = Math.abs(netChange) / Math.max(distanceKm, 1);
          if (dropPerKm >= 20) {
            rollingFactor = 0.85;
          } else if (dropPerKm <= 5) {
            rollingFactor = 1.0;
          } else {
            // interpolación lineal entre 5 y 20 m/km
            rollingFactor = 1.0 - ((dropPerKm - 5) / 15) * 0.15;
          }
        } else if (isUphillTrip) {
          rollingFactor = 1.05; // 🔧 CAL: subida Anapoima→Bog real 30% predicho 26%
        } else if (isMountainMixed) {
          // 🔧 CAL conservadora: era 0.80 (asumía 50-60km/h). A 80-97km/h
          // sostenidos el arrastre aerodinámico es mayor → sesgo a zona segura.
          rollingFactor = 0.86;
        }
        
        // 🆕 Factor de peso en consumo plano (más peso = más resistencia rodadura)
        // Referencia: peso base del vehículo. Cada 100kg extra = +3% consumo plano
        const weightFactor = 1.0 + ((vehicleWeightKg - vehicleBaseWeightKg) / 100) * 0.03;
        
        const speedF = cruiseKmh ? cruiseSpeedFactor(routeData.steps, cruiseKmh) : 1;
        if (cruiseKmh) console.log(`[CONSUMPTION]   Velocidad crucero ${cruiseKmh} km/h -> factor plano x${speedF.toFixed(2)}`);
        const energyFlatWh = distanceKm * consumptionWhPerKm * rollingFactor * weightFactor * speedF;
        
        // 3. ENERGÍA PARA SUBIR (eficiencia motor 82% - calibrado con Gir→Bog real: 57% en 116km)
        let energyToClimbWh = (vehicleWeightKg * gravity * gainM) / 3600 / 0.82;
        
        // 4. ENERGÍA RECUPERADA AL BAJAR (regeneración 92% - calibrado con Bog→Gir real: 5% en 119km)
        const regenEfficiency = 0.80; // antes 0.92: optimista en bajadas largas
        const energyRegenWh = (vehicleWeightKg * gravity * lossM) / 3600 * regenEfficiency;
        
        // 5. ENERGÍA TOTAL (sin efecto montaña rusa - calibración real lo cubre)
        let totalEnergyWh = energyFlatWh + energyToClimbWh - energyRegenWh;
        
        // 7. MÍNIMO FÍSICO: luces, AC, pantalla, etc. (~20 Wh/km)
        const minEnergyWh = distanceKm * 20;
        if (totalEnergyWh < minEnergyWh) totalEnergyWh = minEnergyWh;
        
        // 8. CONVERTIR A % DE BATERÍA
        totalConsumptionPercent = (totalEnergyWh / 1000) / batteryKwh * 100;
        
        console.log(`[CONSUMPTION] 🏔️ Cálculo FÍSICO con altimetría:`);
        console.log(`[CONSUMPTION]   Tipo: ${isDownhillTrip ? 'BAJADA NETA' : 'MIXTO/SUBIDA'}`);
        console.log(`[CONSUMPTION]   Ascenso: +${gainM}m | Descenso: -${lossM}m | Neto: ${netChange}m`);
        console.log(`[CONSUMPTION]   Energía plano: ${(energyFlatWh/1000).toFixed(1)} kWh`);
        console.log(`[CONSUMPTION]   Energía subida: +${(energyToClimbWh/1000).toFixed(1)} kWh ${isDownhillTrip ? '(reducida 30% montaña rusa)' : ''}`);
        console.log(`[CONSUMPTION]   Regeneración: -${(energyRegenWh/1000).toFixed(1)} kWh (80% eficiencia)`);
        console.log(`[CONSUMPTION]   Energía total: ${(totalEnergyWh/1000).toFixed(1)} kWh`);
        console.log(`[CONSUMPTION]   Consumo: ${totalConsumptionPercent.toFixed(1)}% (batería ${batteryKwh} kWh)`);
        console.log(`[CONSUMPTION]   vs plano: ${(distanceKm * adjustedConsumption).toFixed(1)}%`);
      } else {
        totalConsumptionPercent = distanceKm * adjustedConsumption;
        console.log(`[CONSUMPTION] ➡️ Ruta plana (${totalVertical}m cambio), consumo: ${totalConsumptionPercent.toFixed(1)}%`);
      }
    } else {
      totalConsumptionPercent = distanceKm * adjustedConsumption;
      console.log(`[CONSUMPTION] ⚠️ Sin altimetría, consumo plano: ${totalConsumptionPercent.toFixed(1)}%`);
    }
    
    // PREMIUM A/C: energia por tiempo de viaje
    let acInfo = null;
    if (acMode === 'on') {
      const tC = acTempC != null ? acTempC : 25;
      const acKw = tC >= 28 ? 1.0 : (tC >= 22 ? 0.7 : 0.4); // CAL: Ricaurte-Bog -8 pts con 1.4
      const acH = (routeData.durationSeconds || 0) / 3600;
      const acPct = (acKw * acH) / batteryKwh * 100;
      totalConsumptionPercent += acPct;
      acInfo = { mode: 'on', kw: acKw, hours: acH, percent: acPct, temp_c: acTempC };
      console.log(`[CONSUMPTION] A/C ${acKw} kW x ${acH.toFixed(2)} h = +${acPct.toFixed(1)}%`);
    } else if (acMode === 'off') {
      acInfo = { mode: 'off' };
    }

    // 🔧 FIX: Agregar estimatedConsumption dentro de elevationData para que el frontend lo lea
    if (elevationData) {
      elevationData.estimatedConsumption = totalConsumptionPercent;
    }

    console.log('[ROUTE] ✅ Ruta calculada con', usedProvider.toUpperCase());
    console.log('[ROUTE]   Distancia:', distanceKm.toFixed(1), 'km');
    console.log('[ROUTE]   Duración:', Math.round(routeData.durationSeconds / 60), 'min');
    console.log('[ROUTE]   Puntos:', routeData.points.length);
    console.log('[ROUTE]   Steps:', routeData.steps.length);
    console.log('[ROUTE]   Consumo:', totalConsumptionPercent.toFixed(1), '%');
    console.log('[ROUTE]   Waypoints:', waypoints ? 'SÍ' : 'NO');

    const pointsArray = routeData.points.map(p => ({ lat: p.lat, lon: p.lon }));
    
    const response = {
      polyline: pointsArray,  // Nombre nuevo
      points: pointsArray,    // 🔧 FIX: Compatibilidad con Flutter (espera 'points')
      distance_km: distanceKm,
      duration_sec: routeData.durationSeconds,
      duration_min: routeData.durationSeconds / 60,  // 🔧 FIX: Compatibilidad con Flutter
      durationSeconds: routeData.durationSeconds,    // 🔧 FIX: Compatibilidad adicional
      steps: routeData.steps,
      elevation: elevationData,
      consumption_percent: totalConsumptionPercent,
      ac: acInfo,
      weather: weatherInfo, // 🌤️ Info de clima aplicada
      provider: usedProvider,
      waypoints_applied: !!waypoints,  // 🆕 Flag para que el frontend sepa
      vehicle: {
        id: vehicleId,
        battery_kwh: batteryKwh,
        consumption_rate: adjustedConsumption
      }
    };

    // Guardar en caché
    setCachedRoute(origin, destination, waypoints, vehicleId + (req.query.recalc === '1' ? '__recalc' : ''), cachePax, response, waypointsStrict);

    return res.json(response);

  } catch (error) {
    console.error('[ROUTE] ❌ Error general:', error);
    return res.status(500).json({ 
      error: 'route_failed', 
      detail: error.message 
    });
  }
});

// ===== ENDPOINT: Rutas alternativas con comparación =====
app.get('/route-alternatives', async (req, res) => {
  try {
    const origin = String(req.query.from || req.query.origin || '');
    const destination = String(req.query.to || req.query.destination || '');
    const vehicleId = String(req.query.vehicle_id || 'generic');
    const passengers = parseInt(req.query.passengers) || 1;

    if (!origin || !destination) {
      return res.status(400).json({ error: 'BadRequest', detail: 'from y to requeridos' });
    }
    // 🆕 Verificar cache primero
    const waypoints = String(req.query.waypoints || '');
    const cacheKey = `${origin}_${destination}_${waypoints}_${vehicleId}_${passengers}`;
    const cached = altRoutesCache.get(altKey3(cacheKey));
    if (cached && (Date.now() - cached.timestamp) < ALT_ROUTES_CACHE_TTL) {
      console.log('[ALT-ROUTES] ⚡ Cache HIT:', cacheKey);
      return res.json(cached.data);
    }

    console.log('[ALT-ROUTES] 🔀 Calculando alternativas:', origin, '→', destination);

    // Pedir alternativas a Google
    const params = {
      origin, destination,
      // Tráfico en vivo solo para premium (SKU Advanced cuesta el doble)
      ...((typeof req !== 'undefined' && req.query && req.query.premium === '1') ? { departure_time: 'now', traffic_model: 'best_guess' } : {}),
      alternatives: true,  // 🔧 Desactivado para reducir costos - solo ruta principal
      language: 'es',
      units: 'metric',
      key: GOOGLE_MAPS_API_KEY
    };
    // 🆕 Agregar waypoints si el usuario los pasó (paradas intermedias)
    if (waypoints) {
      params.waypoints = capWaypoints(waypoints);
      console.log('[ALT-ROUTES] 📍 Waypoints agregados:', waypoints.split('|').length);
    }

    let response = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
      params, timeout: 15000
    });

    if (response.data.status !== 'OK') {
      // Reintentar sin departure_time si la ruta es muy larga
      if (response.data.status === 'MAX_ROUTE_LENGTH_EXCEEDED') {
        console.log('[ALT-ROUTES] ⚠️ Ruta muy larga, reintentando sin departure_time...');
        const retryParams = { ...params };
        delete retryParams.departure_time;
        delete retryParams.traffic_model;
        const retryResp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
          params: retryParams, timeout: 15000
        });
        if (retryResp.data.status === 'OK') {
          response = retryResp;
        } else {
          return res.status(502).json({ error: 'google_error', detail: retryResp.data.status });
        }
      } else {
        return res.status(502).json({ error: 'google_error', detail: response.data.status });
      }
    }

    const routes = response.data.routes;
    console.log(`[ALT-ROUTES] 📊 Google devolvió ${routes.length} rutas`);

    // Ya no necesitamos forzar tercera alternativa - la ruta EV optimizada
    // se agrega en el frontend como primera opción "Recomendada"

    // Perfil del vehículo
    const profile = VEHICLE_PROFILES[vehicleId] || VEHICLE_PROFILES['generic'];
    const batteryKwh = profile.batteryKwh || 60;
    const baseRate = profile.consumptionRate || 0.28;
    const weightFactor = 1 + (passengers - 1) * 0.015;

    // Usar peajes ya cargados en memoria (variable global)
    const peajesArr = peajesData?.peajes || [];

    const alternatives = [];

    for (let i = 0; i < Math.min(routes.length, 3); i++) {
      const route = routes[i];
      // 🆕 Sumar TODOS los legs (importante cuando hay waypoints)
      const legs = route.legs || [];
      let distanceM = 0;
      let durationSec = 0;
      for (const leg of legs) {
        distanceM += leg.distance?.value || 0;
        durationSec += (leg.duration_in_traffic?.value || leg.duration?.value || 0);
      }
      const distanceKm = distanceM / 1000;
      const durationMin = Math.round(durationSec / 60);

      // Decodificar polyline para buscar peajes cercanos
      const points = decodeGooglePolyline(route.overview_polyline.points);

      // Consumo estimado (simplificado — sin elevación para rapidez)
      const consumptionPercent = distanceKm * baseRate * weightFactor;

      // Buscar peajes en la ruta (proximidad 800m)
      let totalTolls = 0;
      let tollCount = 0;
      const tollsFound = [];

      for (const peaje of peajesArr) {
        if (!peaje.lat || !peaje.lon) continue;
        let minDist = Infinity;
        const kx = 111.32 * Math.cos(peaje.lat * Math.PI / 180), ky = 110.574;
        for (let p = 1; p < points.length; p++) {
          const ax = (points[p-1].lon - peaje.lon) * kx, ay = (points[p-1].lat - peaje.lat) * ky;
          const bx = (points[p].lon - peaje.lon) * kx, by = (points[p].lat - peaje.lat) * ky;
          const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
          const tt = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
          const d = Math.hypot(ax + tt * dx, ay + tt * dy);
          if (d < minDist) minDist = d;
        }
        if (minDist < 0.4) { // distancia al tramo de ruta, no solo a los vertices
          const tarifa = peaje.tarifa_cat1 || peaje.tarifa || 0;
          totalTolls += tarifa;
          tollCount++;
          tollsFound.push(peaje.nombre || 'Peaje');
        }
      }

      // Clasificar la ruta
      let label, tag;
      const ref = alternatives[0];
      const refTolls = ref?.total_tolls_cop || 0;
      const refDuration = ref?.duration_min || Infinity;
      const refDistance = ref?.distance_km || Infinity;
      
      if (i === 0) {
        label = 'Recomendada';
        tag = '⚡';
      } else if (consumptionPercent < alternatives[0]?.consumption_percent * 0.9) {
        label = 'Más eficiente';
        tag = '🔋';
      } else if (refTolls > 0 && totalTolls < refTolls * 0.7) {
        label = 'Menos peajes';
        tag = '💰';
      } else if (durationMin < refDuration * 0.95) {
        label = 'Más rápida';
        tag = '⚡';
      } else if (distanceKm < refDistance * 0.95) {
        label = 'Más corta';
        tag = '📏';
      } else {
        label = route.summary || `Ruta ${i + 1}`;
        tag = '🔀';
      }

      // 🆕 Calcular ratio de tráfico SUMANDO todos los legs (importante con waypoints)
      let totalFreeFlow = 0;
      let totalWithTraffic = 0;
      for (const lg of legs) {
        const ff = lg.duration?.value || 0;
        totalFreeFlow += ff;
        totalWithTraffic += (lg.duration_in_traffic?.value || ff);
      }
      const trafficRatio = totalFreeFlow > 0 ? totalWithTraffic / totalFreeFlow : 1.0;
      console.log(`[ALT-ROUTES] 🚦 Ruta ${i} traffic ratio: ${trafficRatio.toFixed(2)} (${Math.round(totalFreeFlow/60)}min free → ${Math.round(totalWithTraffic/60)}min traffic)`);
      // 🆕 Extraer steps de TODOS los legs (concat) para soportar waypoints
      const allSteps = legs.flatMap(lg => lg.steps || []);
      const steps = allSteps.map(s => {
        const distanceM = s.distance?.value || 0;
        const durationSec = s.duration?.value || 0;
        const durationTrafficSec = Math.round(durationSec * trafficRatio);
        
        const distanceKmStep = distanceM / 1000;
        const freeFlowHours = durationSec / 3600;
        const freeFlowSpeed = freeFlowHours > 0 ? distanceKmStep / freeFlowHours : 60;
        const trafficHours = durationTrafficSec / 3600;
        const trafficSpeed = trafficHours > 0 ? distanceKmStep / trafficHours : freeFlowSpeed;
        
        let trafficLevel = 'free';
        if (distanceM > 100) {
          if (trafficSpeed < 10) trafficLevel = 'heavy';
          else if (trafficSpeed < 25) trafficLevel = 'slow';
          else if (trafficSpeed < 45) trafficLevel = 'moderate';
        }
        
        return {
          text: (s.html_instructions || '').replace(/<[^>]*>/g, ''),
          offset: 0,
          length_m: distanceM,
          distance: distanceM,
          duration: durationSec,
          duration_traffic: durationTrafficSec,
          speed_kmh: Math.round(trafficSpeed),
          free_flow_speed: Math.round(freeFlowSpeed),
          traffic_level: trafficLevel,
          maneuver: s.maneuver || '',
          start_location: s.start_location || {},
          end_location: s.end_location || {},
          polyline: s.polyline?.points || '',
        };
      });
      
      // Calcular offsets acumulados
      let cumOffset = 0;
      for (const st of steps) {
        st.offset = cumOffset;
        cumOffset += st.length_m;
      }

        // 🆕 Generar polyline detallada uniendo TODOS los steps de TODOS los legs
        // (importante con waypoints: cada leg trae sus propios steps)
        let detailedPoints = [];
        for (const lg of legs) {
          for (const s of (lg.steps || [])) {
            if (s.polyline?.points) {
              const stepPts = decodeGooglePolyline(s.polyline.points);
              // Evitar duplicar el último punto del step anterior con el primero del siguiente
              if (detailedPoints.length > 0 && stepPts.length > 0) {
                detailedPoints = detailedPoints.concat(stepPts.slice(1));
              } else {
                detailedPoints = detailedPoints.concat(stepPts);
              }
            }
          }
        }
        // Si tenemos polyline detallada, re-encodificarla; si no, usar overview
        let polylineEncoded;
        if (detailedPoints.length > 10) {
          polylineEncoded = encodeGooglePolyline(detailedPoints);
        } else {
          polylineEncoded = route.overview_polyline.points;
        }

        alternatives.push({
        index: i,
        label,
        tag,
        distance_km: Math.round(distanceKm * 10) / 10,
        duration_min: durationMin,
        duration_text: `${Math.floor(durationSec / 3600)}h ${Math.floor((durationSec % 3600) / 60)}min`,
        consumption_percent: Math.round(consumptionPercent * 10) / 10,
        toll_count: tollCount,
        total_tolls_cop: totalTolls,
        tolls: tollsFound,
        summary: route.summary || '',
        polyline_encoded: polylineEncoded,
        steps: steps,
        warnings: route.warnings || []
      });

      console.log(`[ALT-ROUTES]   Ruta ${i}: ${distanceKm.toFixed(0)}km, ${durationMin}min, ${consumptionPercent.toFixed(1)}%, ${tollCount} peajes ($${totalTolls}), via: ${route.summary}`);
    }

    const result = {
      origin, destination,
      count: alternatives.length,
      alternatives
    };
    // 🆕 Guardar en cache
    altRoutesCache.set(altKey3(cacheKey), { data: result, timestamp: Date.now() });
    console.log(`[ALT-ROUTES] 💾 Guardado en cache (size: ${altRoutesCache.size})`);
    return res.json(result);

  } catch (error) {
    console.error('[ALT-ROUTES] ❌ Error:', error.message);
    return res.status(500).json({ error: 'alternatives_failed', detail: error.message });
  }
});

app.get('/tolls-in-route', async (req, res) => {
  try {
    const origin = String(req.query.from || '');
    const destination = String(req.query.to || '');
    const waypoints = req.query.waypoints ? String(req.query.waypoints) : null;

    if (!origin || !destination) {
      return res.status(400).json({ error: 'BadRequest', detail: 'from y to requeridos' });
    }

    // Usar Google Directions para obtener la ruta
    const params = {
      origin, destination,
      ...((typeof req !== 'undefined' && req.query && req.query.premium === '1') ? { departure_time: 'now' } : {}),
      language: 'es',
      units: 'metric',
      key: GOOGLE_MAPS_API_KEY
    };
    if (waypoints) params.waypoints = capWaypoints(waypoints);

    const gResp = await axios.get('https://maps.googleapis.com/maps/api/directions/json', {
      params, timeout: 15000
    });

    if (gResp.data.status !== 'OK' || !gResp.data.routes.length) {
      return res.json({ tolls: [], totalCost: 0, count: 0 });
    }

    const route = gResp.data.routes[0];
    // Usar polylines detalladas de cada step (más preciso que overview_polyline)
    let routePoints = [];
    for (const leg of route.legs) {
      for (const step of leg.steps) {
        if (step.polyline?.points) {
          routePoints = routePoints.concat(decodeGooglePolyline(step.polyline.points));
        }
      }
    }
    // Fallback a overview si no hay steps
    if (routePoints.length === 0) {
      routePoints = decodeGooglePolyline(route.overview_polyline.points);
    }

    if (routePoints.length === 0) {
      return res.json({ tolls: [], totalCost: 0, count: 0 });
    }

    console.log(`[PEAJES] Analizando ruta Google con ${routePoints.length} puntos`);

    const tollsOnRoute = [];
    const peajesArr = peajesData?.peajes || [];

    for (const peaje of peajesArr) {
      if (!peaje.lat || !peaje.lon) continue;
      let closestIdx = -1;
      let minDist = Infinity;
      const step = Math.max(1, Math.floor(routePoints.length / 2000));
      for (let i = 0; i < routePoints.length; i += step) {
        const d = haversineDistance(peaje.lat, peaje.lon, routePoints[i].lat, routePoints[i].lon);
        if (d < minDist) { minDist = d; closestIdx = i; }
      }
      // Refinar cerca del punto mas cercano
      if (closestIdx >= 0 && minDist < 2) {
        const from = Math.max(0, closestIdx - step * 2);
        const to = Math.min(routePoints.length - 1, closestIdx + step * 2);
        for (let i = from; i <= to; i++) {
          const d = haversineDistance(peaje.lat, peaje.lon, routePoints[i].lat, routePoints[i].lon);
          if (d < minDist) { minDist = d; closestIdx = i; }
        }
      }
      if (minDist <= 0.3) {
        let distFromOrigin = 0;
        for (let i = 0; i < closestIdx; i++) {
          distFromOrigin += haversineDistance(routePoints[i].lat, routePoints[i].lon, routePoints[i+1].lat, routePoints[i+1].lon);
        }
        tollsOnRoute.push({
          id: peaje.id, nombre: peaje.nombre, lat: peaje.lat, lon: peaje.lon,
          via: peaje.via, tarifa: peaje.tarifa_cat1 || peaje.tarifa || 0,
          distanceFromOrigin: Math.round(distFromOrigin * 1000)
        });
      }
    }

    tollsOnRoute.sort((a, b) => a.distanceFromOrigin - b.distanceFromOrigin);
    
    // 🔧 FIX: Deduplicar peajes del mismo nombre en sentidos opuestos
    // Si dos peajes tienen nombres similares y están a menos de 30km entre sí,
    // solo quedarse con el más cercano a la ruta (menor minDist)
    const dedupedTolls = [];
    for (const toll of tollsOnRoute) {
      const baseName = toll.nombre.replace(/\s*(TOLIMA|QUIND[IÍ]O|NORTE|SUR|ESTE|OESTE|SENTIDO\s+\w+|IDA|VUELTA|RETORNO)\s*/gi, '').trim().toUpperCase();
      const duplicate = dedupedTolls.find(t => {
        const tBaseName = t.nombre.replace(/\s*(TOLIMA|QUIND[IÍ]O|NORTE|SUR|ESTE|OESTE|SENTIDO\s+\w+|IDA|VUELTA|RETORNO)\s*/gi, '').trim().toUpperCase();
        if (tBaseName !== baseName) return false;
        // Están a menos de 30km de distancia en la ruta
        const distDiff = Math.abs(t.distanceFromOrigin - toll.distanceFromOrigin);
        return distDiff < 30000; // 30km
      });
      
      if (!duplicate) {
        dedupedTolls.push(toll);
      } else {
        console.log(`[PEAJES] 🔄 Deduplicado: "${toll.nombre}" (duplicado de "${duplicate.nombre}", diff: ${Math.abs(toll.distanceFromOrigin - duplicate.distanceFromOrigin)/1000}km)`);
      }
    }
    
    const finalTolls = dedupedTolls;
    const totalCost = finalTolls.reduce((sum, t) => sum + t.tarifa, 0);

    console.log(`[PEAJES] Encontrados ${finalTolls.length} peajes (${tollsOnRoute.length - finalTolls.length} duplicados eliminados), total: $${totalCost.toLocaleString('es-CO')}`);
    res.json({ tolls: finalTolls, totalCost, count: finalTolls.length });
  } catch (error) {
    console.error('[PEAJES] Error:', error.message);
    res.status(500).json({ error: 'tolls_failed', detail: error.message });
  }
});

// 🚧 Buscar peajes sobre una polyline dada (sin recalcular ruta)
app.post('/tolls-on-polyline', (req, res) => {
  try {
    const { points } = req.body; // [{lat, lon}, ...]
    if (!points || points.length < 2) {
      return res.json({ tolls: [], totalCost: 0, count: 0 });
    }

    const peajesArr = peajesData?.peajes || [];
    const tollsOnRoute = [];
    const usedIds = new Set();

    for (const peaje of peajesArr) {
      if (!peaje.lat || !peaje.lon || usedIds.has(peaje.id)) continue;
      let minDist = Infinity;
      const step = Math.max(1, Math.floor(points.length / 2000));
      for (let p = 0; p < points.length; p += step) {
        const d = haversineDistance(peaje.lat, peaje.lon, points[p].lat, points[p].lon);
        if (d < minDist) minDist = d;
      }
      if (minDist < 0.3) { // 300m de la ruta
        usedIds.add(peaje.id);
        // Calcular distancia desde el origen
        let distFromOrigin = 0;
        for (let p = step; p < points.length; p += step) {
          distFromOrigin += haversineDistance(points[p-step].lat, points[p-step].lon, points[p].lat, points[p].lon) * 1000;
          const d = haversineDistance(peaje.lat, peaje.lon, points[p].lat, points[p].lon);
          if (d < 1.0) break;
        }
        tollsOnRoute.push({
          id: peaje.id,
          nombre: peaje.nombre,
          lat: peaje.lat,
          lon: peaje.lon,
          via: peaje.via || peaje.ubicacion || '',
          tarifa: peaje.tarifa_cat1 || peaje.tarifa || 0,
          distanceFromOrigin: Math.round(distFromOrigin)
        });
      }
    }

    tollsOnRoute.sort((a, b) => a.distanceFromOrigin - b.distanceFromOrigin);
    // Deduplicar el mismo peaje registrado en ambos sentidos (< 30 km, mismo nombre base)
    const baseName = (n) => String(n || '').replace(/\s*(TOLIMA|QUIND[IÍ]O|NORTE|SUR|ESTE|OESTE|SENTIDO\s+\w+|IDA|VUELTA|RETORNO)\s*/gi, '').trim().toUpperCase();
    for (let i = tollsOnRoute.length - 1; i > 0; i--) {
      for (let j = 0; j < i; j++) {
        if (baseName(tollsOnRoute[j].nombre) === baseName(tollsOnRoute[i].nombre) &&
            Math.abs(tollsOnRoute[i].distanceFromOrigin - tollsOnRoute[j].distanceFromOrigin) < 30000) {
          tollsOnRoute.splice(i, 1);
          break;
        }
      }
    }
    const totalCost = tollsOnRoute.reduce((s, t) => s + t.tarifa, 0);
    console.log(`[TOLLS-POLYLINE] ${tollsOnRoute.length} peajes, $${totalCost.toLocaleString('es-CO')}`);
    // Municipios por los que pasa la ruta (cabecera a menos de 2 km)
    const towns = [];
    if (municipiosData.length && points.length > 1) {
      let minLa = Infinity, maxLa = -Infinity, minLo = Infinity, maxLo = -Infinity;
      for (const pt of points) {
        if (pt.lat < minLa) minLa = pt.lat; if (pt.lat > maxLa) maxLa = pt.lat;
        if (pt.lon < minLo) minLo = pt.lon; if (pt.lon > maxLo) maxLo = pt.lon;
      }
      const mg = 0.03;
      const first = points[0], lastPt = points[points.length - 1];
      const pstep = Math.max(1, Math.floor(points.length / 2000));
      for (const m of municipiosData) {
        if (m.lat < minLa - mg || m.lat > maxLa + mg || m.lon < minLo - mg || m.lon > maxLo + mg) continue;
        if (haversineDistance(m.lat, m.lon, first.lat, first.lon) < 3) continue;
        if (haversineDistance(m.lat, m.lon, lastPt.lat, lastPt.lon) < 3) continue;
        let best = Infinity, bestP = 0;
        for (let q = 0; q < points.length; q += pstep) {
          const dd = haversineDistance(m.lat, m.lon, points[q].lat, points[q].lon);
          if (dd < best) { best = dd; bestP = q; }
        }
        if (best < 2.0) towns.push({ nombre: m.n, depto: m.d, lat: m.lat, lon: m.lon, idx: bestP });
      }
      towns.sort((a, b) => a.idx - b.idx);
    }
    console.log(`[TOLLS-POLYLINE] ${towns.length} municipios en la ruta`);
    res.json({ tolls: tollsOnRoute, totalCost, count: tollsOnRoute.length, towns });
  } catch (e) {
    console.error('[TOLLS-POLYLINE] Error:', e.message);
    res.json({ tolls: [], totalCost: 0, count: 0 });
  }
});

// ==================== EV ROUTING (HERE EV API) ====================
// Endpoint para calcular rutas optimizadas para vehículos eléctricos
// Usa HERE Routing API v8 con parámetros EV para calcular paradas de carga automáticas

app.get('/ev-route', async (req, res) => {
  try {
    const origin = String(req.query.from || req.query.origin || '');
    const destination = String(req.query.to || req.query.destination || '');
    const lang = String(req.query.lang || 'es-ES');
    const debug = req.query.debug != null;

    // Parámetros del vehículo eléctrico
    const initialCharge = Number(req.query.initialCharge) || 80; // kWh de carga inicial
    const maxCharge = Number(req.query.maxCharge) || 100; // Capacidad máxima en kWh
    const connectorType = String(req.query.connectorType || 'iec62196Type2Combo'); // CCS2 por defecto
    
    // Consumo del vehículo (kWh/km a diferentes velocidades)
    // Formato: velocidad1,consumo1,velocidad2,consumo2,...
    const freeFlowSpeedTable = String(req.query.freeFlowSpeedTable || 
      '0,0.168,27,0.168,45,0.183,60,0.196,75,0.207,90,0.238,100,0.26,110,0.296,120,0.337,130,0.38');
    
    // Curva de carga (kWh, kW) - potencia de carga a diferentes niveles
    const chargingCurve = String(req.query.chargingCurve || 
      '0,100,20,95,40,90,60,80,70,65,80,50,90,30,95,15,100,5');
    
    // Consumo auxiliar (clima, etc) en kW
    let auxiliaryConsumption = Number(req.query.auxiliaryConsumption) || 1.5;

    // 🌤️ Ajustar auxiliar por clima real
    let evWeatherInfo = null;
    try {
      const [oLat, oLon] = origin.split(',').map(Number);
      const [dLat, dLon] = destination.split(',').map(Number);
      const midLat = (oLat + dLat) / 2;
      const midLon = (oLon + dLon) / 2;
      const weather = await getWeatherAt(midLat, midLon);
      if (weather) {
        const temp = weather.temp_c;
        // A/C o calefacción incrementan consumo auxiliar
        if (temp < 10) auxiliaryConsumption = 3.0; // Calefacción
        else if (temp < 18) auxiliaryConsumption = 2.0;
        else if (temp > 32) auxiliaryConsumption = 3.0; // A/C fuerte
        else if (temp > 28) auxiliaryConsumption = 2.5; // A/C moderado
        // 18-28°C = 1.5 kW (default, ventilación básica)
        
        evWeatherInfo = {
          temperature: weather.temp_c,
          condition: weather.condition,
          description: weather.description,
          icon: weather.icon,
          auxiliaryConsumption,
        };
        console.log(`[EV-ROUTE] 🌤️ Clima: ${temp}°C → auxiliar: ${auxiliaryConsumption} kW`);
      }
    } catch (e) {
      console.error('[EV-ROUTE] ⚠️ Clima no disponible:', e.message);
    }
    
    // Consumo por elevación (Wh/m)
    const ascent = Number(req.query.ascent) || 9;
    const descent = Number(req.query.descent) || 4.3;
    
    // Límites de carga (como porcentaje de maxCharge, no valores absolutos)
    // HERE espera estos valores en la misma unidad que maxCharge
    const maxChargeAfterChargingStation = Math.min(
      Number(req.query.maxChargeAfterStation) || Math.round(maxCharge * 0.8), 
      maxCharge
    );
    const minChargeAtChargingStation = Math.min(
      Number(req.query.minChargeAtStation) || Math.round(maxCharge * 0.1), 
      maxCharge
    );
    const minChargeAtDestination = Math.min(
      Number(req.query.minChargeAtDestination) || Math.round(maxCharge * 0.1), 
      maxCharge
    );

    console.log('[EV-ROUTE] ⚡ Calculando ruta EV:');
    console.log('[EV-ROUTE]   Origen:', origin);
    console.log('[EV-ROUTE]   Destino:', destination);
    console.log('[EV-ROUTE]   Carga inicial:', initialCharge, 'kWh');
    console.log('[EV-ROUTE]   Capacidad:', maxCharge, 'kWh');
    console.log('[EV-ROUTE]   Conector:', connectorType);

    if (!origin || !destination) {
      return res.status(400).json({ 
        error: 'BadRequest', 
        detail: 'origin/from y destination/to son requeridos (lat,lon)' 
      });
    }
    if (!HERE_API_KEY) {
      return res.status(500).json({ 
        error: 'ev_route_failed', 
        detail: 'HERE_API_KEY faltante' 
      });
    }

    const url = 'https://router.hereapi.com/v8/routes';
    
    const params = {
      transportMode: 'car',
      routingMode: 'fast',
      origin,
      destination,
      return: 'summary,polyline,actions,instructions,turnByTurnActions',
      lang,
      apiKey: HERE_API_KEY,
      
      // ⚡ Parámetros EV
      'ev[makeReachable]': 'true',
      'ev[initialCharge]': initialCharge,
      'ev[maxCharge]': maxCharge,
      'ev[chargingCurve]': chargingCurve,
      'ev[connectorTypes]': connectorType,
      'ev[freeFlowSpeedTable]': freeFlowSpeedTable,
      'ev[auxiliaryConsumption]': auxiliaryConsumption,
      'ev[ascent]': ascent,
      'ev[descent]': descent,
      'ev[maxChargeAfterChargingStation]': maxChargeAfterChargingStation,
      'ev[minChargeAtChargingStation]': minChargeAtChargingStation,
      'ev[minChargeAtDestination]': minChargeAtDestination
    };

    console.log('[EV-ROUTE] 📡 Llamando a HERE EV Routing API...');
    const startTime = Date.now();
    
    const r = await axios.get(url, { params, timeout: 30000 });
    
    const elapsed = Date.now() - startTime;
    console.log(`[EV-ROUTE] ⏱️  Respuesta en ${elapsed}ms`);
    
    // Log de la respuesta de HERE
    console.log('[EV-ROUTE] 📦 Respuesta HERE routes:', r.data?.routes?.length || 0);
    
    if (debug) return res.json(r.data);

    const route = r.data?.routes?.[0];
    if (!route) {
      console.log('[EV-ROUTE] ❌ HERE no devolvió rutas. Data:', JSON.stringify(r.data).substring(0, 500));
      return res.status(502).json({ 
        error: 'NoRoute', 
        detail: 'HERE no devolvió rutas para vehículos eléctricos. Puede que no haya cargadores disponibles en la ruta.',
        hereResponse: r.data
      });
    }
    
    console.log('[EV-ROUTE] ✅ Ruta encontrada con', route.sections?.length || 0, 'secciones');

    // Procesar secciones
    const sections = route.sections || [];
    let allPoints = [];
    let totalDistance = 0;
    let totalDuration = 0;
    const chargingStops = [];

    console.log(`[EV-ROUTE] 📍 Procesando ${sections.length} secciones...`);

    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const sectionType = section.type || 'vehicle';
      
      // Decodificar polyline
      if (section.polyline) {
        try {
          const sectionPoints = decodeFlexToPoints(section.polyline);
          if (allPoints.length > 0 && sectionPoints.length > 0) {
            allPoints = allPoints.concat(sectionPoints.slice(1));
          } else {
            allPoints = allPoints.concat(sectionPoints);
          }
        } catch (e) {
          console.error('[EV-ROUTE] Error decodificando polyline:', e.message);
        }
      }
      
      const summary = section.summary || {};
      totalDistance += Number(summary.length) || 0;
      totalDuration += Number(summary.duration) || 0;
      
      // Extraer paradas de carga
      const postActions = section.postActions || [];
      const chargingAction = postActions.find(a => a.action === 'charging');
      
      if (chargingAction) {
        const arrival = section.arrival || {};
        const place = arrival.place || {};
        const location = place.location || {};
        const chargingStation = place.chargingStation || {};
        
        chargingStops.push({
          index: chargingStops.length + 1,
          lat: location.lat,
          lon: location.lng,
          name: chargingStation.name || place.name || 'Estación de carga',
          address: place.address?.label || '',
          operator: chargingStation.operator?.name || chargingStation.brand?.name || '',
          arrivalCharge: chargingAction.arrivalCharge,
          targetCharge: chargingAction.targetCharge,
          chargingTime: chargingAction.duration,
          chargingPower: chargingAction.chargingPower,
          connectors: (chargingStation.connectors || []).map(c => ({
            type: c.connectorType?.id || c.type,
            power: c.maxPowerInKw,
            current: c.currentType
          })),
          arrivalSoc: maxCharge > 0 ? Math.round((chargingAction.arrivalCharge / maxCharge) * 100) : 0,
          targetSoc: maxCharge > 0 ? Math.round((chargingAction.targetCharge / maxCharge) * 100) : 80,
          chargeTimeMin: Math.round((chargingAction.duration || 0) / 60)
        });
        
        console.log(`[EV-ROUTE]   ⚡ Cargador ${chargingStops.length}: ${chargingStation.name || 'N/A'}`);
        console.log(`[EV-ROUTE]      ${chargingAction.arrivalCharge}→${chargingAction.targetCharge} kWh, ${Math.round((chargingAction.duration || 0) / 60)} min`);
      }
    }

    const finalCharge = sections[sections.length - 1]?.arrival?.charge;
    const finalSoc = finalCharge && maxCharge > 0 ? Math.round((finalCharge / maxCharge) * 100) : null;
    const totalChargingTime = chargingStops.reduce((sum, stop) => sum + (stop.chargingTime || 0), 0);

    console.log('[EV-ROUTE] ✅ Ruta EV calculada:');
    console.log('[EV-ROUTE]   Distancia:', (totalDistance / 1000).toFixed(1), 'km');
    console.log('[EV-ROUTE]   Duración:', Math.round(totalDuration / 60), 'min');
    console.log('[EV-ROUTE]   Paradas:', chargingStops.length);
    console.log('[EV-ROUTE]   SOC final:', finalSoc, '%');

    res.json({
      provider: 'here_ev',
      success: true,
      distanceMeters: totalDistance,
      durationSeconds: totalDuration,
      totalDurationSeconds: totalDuration + totalChargingTime,
      hasPolyline: allPoints.length > 0,
      points: allPoints,
      energy: {
        initialCharge,
        finalCharge: finalCharge || 0,
        initialSoc: maxCharge > 0 ? Math.round((initialCharge / maxCharge) * 100) : 0,
        finalSoc: finalSoc || 0,
        maxCharge
      },
      weather: evWeatherInfo, // 🌤️ Clima aplicado
      chargingStops,
      totalChargingStops: chargingStops.length,
      totalChargingTimeMinutes: Math.round(totalChargingTime / 60)
    });

  } catch (err) {
    console.error('[EV-ROUTE] ❌ Error:', err.message);
    console.error('[EV-ROUTE] ❌ Response data:', JSON.stringify(err?.response?.data, null, 2));
    console.error('[EV-ROUTE] ❌ Status:', err?.response?.status);
    
    const status = Number(err?.response?.status) || 500;
    const hereError = err?.response?.data;
    
    let detail = String(err?.message || err);
    let errorCode = 'ev_route_failed';
    
    if (hereError) {
      if (hereError.title === 'Route not found' || hereError.cause === 'No route found') {
        errorCode = 'no_route';
        detail = 'No se encontró una ruta viable con los cargadores disponibles.';
      } else {
        detail = hereError.title || hereError.message || JSON.stringify(hereError);
      }
    }
    
    res.status(status).json({ error: errorCode, detail, hereResponse: hereError });
  }
});

// ==================== COMUNIDAD: REPORTES DE RUTA ====================
const routeReportsCache = new Map(); // key: "origen_destino" -> [reports]

app.post('/community/route-reports', (req, res) => {
  try {
    const { origin, destination, originName, destName, vehicle, vehicleBrand,
            startSoc, endSoc, chargingStops, tips, rating, photos, totalKm, totalTime } = req.body;
    if (!originName || !destName || !vehicle) {
      return res.status(400).json({ error: 'originName, destName y vehicle requeridos' });
    }
    const routeKey = `${(originName||'').toLowerCase().trim()}_${(destName||'').toLowerCase().trim()}`;
    const report = {
      id: `rr_${Date.now()}_${Math.random().toString(36).substr(2,6)}`,
      routeKey, originName: originName?.trim(), destName: destName?.trim(),
      origin, destination, vehicle: vehicle?.trim(), vehicleBrand: (vehicleBrand||'').trim(),
      startSoc: startSoc ?? null, endSoc: endSoc ?? null,
      totalKm: totalKm ?? null, totalTime: totalTime ?? null,
      chargingStops: Array.isArray(chargingStops) ? chargingStops : [],
      tips: (tips||'').trim(), rating: Math.max(1, Math.min(5, rating||5)),
      photos: Array.isArray(photos) ? photos.slice(0,5) : [],
      timestamp: Date.now(), userIP: req.ip||'unknown', likes: 0,
    };
    const existing = routeReportsCache.get(routeKey) || [];
    existing.unshift(report);
    if (existing.length > 100) existing.length = 100;
    routeReportsCache.set(routeKey, existing);
    console.log(`[COMMUNITY] 📝 Reporte: ${originName} → ${destName} | ${vehicle} | ⭐${rating}`);
    io.emit('route-report:added', { routeKey, report: { ...report, userIP: undefined } });
    res.json({ ok: true, report: { ...report, userIP: undefined } });
  } catch (e) {
    console.error('[COMMUNITY] Error reporte:', e);
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/community/route-reports', (req, res) => {
  try {
    const { origin, destination, route } = req.query;
    let routeKey = route ? route.toLowerCase().trim() : null;
    if (!routeKey && origin && destination) {
      routeKey = `${origin.toLowerCase().trim()}_${destination.toLowerCase().trim()}`;
    }
    if (!routeKey) return res.status(400).json({ error: 'route o origin+destination requeridos' });
    
    const reports = routeReportsCache.get(routeKey) || [];
    const allReports = reports.sort((a,b) => b.timestamp - a.timestamp).slice(0,20)
      .map(r => ({ ...r, userIP: undefined }));
    res.json({ routeKey, reports: allReports, count: allReports.length });
  } catch (e) {
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/community/feed', (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit)||20, 50);
    const all = [];
    for (const [, reports] of routeReportsCache) all.push(...reports);
    const feed = all.sort((a,b) => b.timestamp - a.timestamp).slice(0,limit)
      .map(r => ({ ...r, userIP: undefined }));
    res.json({ feed, count: feed.length });
  } catch (e) {
    res.status(500).json({ error: 'Error interno' });
  }
});

app.post('/community/route-reports/:id/like', (req, res) => {
  try {
    const { id } = req.params;
    for (const [, reports] of routeReportsCache) {
      const report = reports.find(r => r.id === id);
      if (report) { report.likes = (report.likes||0) + 1; return res.json({ ok: true, likes: report.likes }); }
    }
    res.status(404).json({ error: 'No encontrado' });
  } catch (e) { res.status(500).json({ error: 'Error interno' }); }
});

// ==================== COMUNIDAD: POIs EV-FRIENDLY ====================
const evPoisCache = new Map();

app.post('/community/pois', (req, res) => {
  try {
    const { name, lat, lon, category, chargerType, chargerSpeed, isFree,
            description, tips, rating, photos, address } = req.body;
    if (!name || !lat || !lon || !category) {
      return res.status(400).json({ error: 'name, lat, lon y category requeridos' });
    }
    const validCats = ['hotel_con_carga','restaurante_con_carga','cafe_con_carga','centro_comercial','parqueadero_con_carga','otro'];
    if (!validCats.includes(category)) return res.status(400).json({ error: `category: ${validCats.join(', ')}` });

    const poi = {
      id: `poi_${Date.now()}_${Math.random().toString(36).substr(2,6)}`,
      name: name.trim(), lat: parseFloat(lat), lon: parseFloat(lon),
      address: (address||'').trim(), category,
      chargerType: chargerType||null, chargerSpeed: chargerSpeed||null,
      isFree: isFree ?? null, description: (description||'').trim(),
      tips: (tips||'').trim(), rating: Math.max(1, Math.min(5, rating||5)),
      photos: Array.isArray(photos) ? photos.slice(0,5) : [], reviews: [],
      timestamp: Date.now(), userIP: req.ip||'unknown', verified: false,
    };
    evPoisCache.set(poi.id, poi);
    console.log(`[COMMUNITY] 📍 POI: ${name} (${category})`);
    res.json({ ok: true, poi: { ...poi, userIP: undefined } });
  } catch (e) {
    res.status(500).json({ error: 'Error interno' });
  }
});

app.get('/community/pois', (req, res) => {
  try {
    const { minLat, maxLat, minLon, maxLon, category, near, radius } = req.query;
    let pois = Array.from(evPoisCache.values());
    if (minLat && maxLat && minLon && maxLon) {
      const mn = { lat: parseFloat(minLat), lon: parseFloat(minLon) };
      const mx = { lat: parseFloat(maxLat), lon: parseFloat(maxLon) };
      pois = pois.filter(p => p.lat >= mn.lat && p.lat <= mx.lat && p.lon >= mn.lon && p.lon <= mx.lon);
    }
    if (near) {
      const [nLat, nLon] = near.split(',').map(Number);
      const rad = parseFloat(radius)||10;
      pois = pois.filter(p => {
        const d = Math.sqrt(Math.pow((p.lat-nLat)*111,2)+Math.pow((p.lon-nLon)*85,2));
        return d <= rad;
      });
    }
    if (category) pois = pois.filter(p => p.category === category);
    res.json({ pois: pois.sort((a,b) => b.timestamp-a.timestamp).slice(0,50).map(p => ({...p, userIP: undefined})), count: pois.length });
  } catch (e) {
    res.status(500).json({ error: 'Error interno' });
  }
});

app.post('/community/pois/:id/review', (req, res) => {
  try {
    const { id } = req.params;
    const { text, rating, vehicle, photos } = req.body;
    if (!text) return res.status(400).json({ error: 'text requerido' });
    const poi = evPoisCache.get(id);
    if (!poi) return res.status(404).json({ error: 'POI no encontrado' });
    const review = {
      id: `rev_${Date.now()}`, text: text.trim(),
      rating: Math.max(1,Math.min(5,rating||5)), vehicle: vehicle||'',
      photos: Array.isArray(photos)?photos.slice(0,3):[], timestamp: Date.now(),
    };
    poi.reviews.push(review);
    const ratings = poi.reviews.map(r => r.rating);
    poi.rating = Math.round(ratings.reduce((a,b)=>a+b,0)/ratings.length*10)/10;
    console.log(`[COMMUNITY] ✍️ Review en ${poi.name}: ⭐${rating}`);
    res.json({ ok: true, review, avgRating: poi.rating });
  } catch (e) {
    res.status(500).json({ error: 'Error interno' });
  }
});

// ==================== CALIBRACIÓN COLABORATIVA ====================

// Endpoint para recibir reportes de viajes reales
app.post('/api/calibration-report', (req, res) => {
  try {
    const report = req.body;
    
    // Validar datos básicos
    if (!report.vehicle_id || !report.battery || !report.route) {
      return res.status(400).json({ 
        error: 'Datos incompletos', 
        required: ['vehicle_id', 'battery', 'route'] 
      });
    }
    
    // Calcular consumo real del usuario
    const distanceKm = report.route.distance_km || 0;
    const consumed = report.battery.consumed_percent || 0;
    const realConsumptionRate = distanceKm > 0 ? consumed / distanceKm : 0;
    
    // Crear registro completo
    const calibrationData = {
      ...report,
      calculated_consumption_rate: realConsumptionRate,
      // Normalizado a 90 km/h (misma curva que cruiseSpeedFactor)
      consumption_rate_at_90: (() => {
        const s = Number(report.metadata && report.metadata.avg_moving_kmh);
        if (!s || s < 20 || s > 140 || !realConsumptionRate) return null;
        const f = 0.5 + 0.5 * Math.pow(s / 90, 2);
        return realConsumptionRate / f;
      })(),
      received_at: new Date().toISOString(),
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`
    };
    
    // Guardar reporte en memoria y en disco
    calibrationReports.push(calibrationData);
    saveCalibrationReports(calibrationReports);
    
    // Logs detallados
    console.log('\n========================================');
    console.log('[CALIBRATION] 📊 NUEVO REPORTE RECIBIDO');
    console.log('========================================');
    console.log(`🚗 Vehículo: ${report.vehicle_id}`);
    console.log(`📍 Ruta: ${report.route.origin || 'N/A'} → ${report.route.destination || 'N/A'}`);
    console.log(`📏 Distancia: ${distanceKm.toFixed(1)} km`);
    console.log(`🔋 Batería: ${report.battery.initial_percent}% → ${report.battery.final_percent}%`);
    console.log(`📉 Consumo: ${consumed.toFixed(1)}%`);
    console.log(`🎯 Consumo real: ${realConsumptionRate.toFixed(4)}%/km`);
    console.log(`📈 Predicción app: ${report.prediction?.estimated_arrival || 'N/A'}%`);
    console.log(`⚖️  Error: ${report.prediction?.error_percent?.toFixed(1) || 'N/A'}%`);
    console.log(`🏎️  Vel. mov: ${report.metadata?.avg_moving_kmh?.toFixed(0) || 'N/A'} km/h · >100: ${report.metadata?.pct_over_100?.toFixed(0) ?? 'N/A'}% · a 90: ${calibrationData.consumption_rate_at_90?.toFixed(4) || 'N/A'}%/km`);
    console.log(`📊 Total reportes: ${calibrationReports.length}`);
    console.log('========================================\n');
    
    res.json({
      success: true,
      message: '¡Gracias por ayudar a mejorar WATTGO EV! 💚',
      report_id: calibrationData.id,
      total_reports: calibrationReports.length
    });
    
  } catch (error) {
    console.error('[CALIBRATION] ❌ Error:', error);
    res.status(500).json({ 
      error: 'Error al guardar reporte',
      detail: error.message 
    });
  }
});

// Endpoint para obtener estadísticas (admin/desarrollo)
app.get('/api/calibration-stats', (req, res) => {
  try {
    const vehicleId = req.query.vehicle_id;

    // FILTRO DE CALIDAD - excluir reportes basura
    const MAX_RATE = 0.45;   // techo fisico kWh/km (imposible por encima)
    const MIN_KM   = 5;      // viajes muy cortos no calibran bien
    const isValid = (r) => {
      const km   = r.route && r.route.distance_km ? r.route.distance_km : 0;
      const rate = r.calculated_consumption_rate || 0;
      return km >= MIN_KM && rate > 0 && rate <= MAX_RATE;
    };

    let baseReports = calibrationReports;
    if (vehicleId) {
      baseReports = calibrationReports.filter(r => r.vehicle_id === vehicleId);
    }

    const filteredReports = baseReports.filter(isValid);
    const excludedCount = baseReports.length - filteredReports.length;

    if (filteredReports.length === 0) {
      return res.json({
        message: 'No hay reportes validos disponibles',
        total_reports: 0,
        excluded_reports: excludedCount
      });
    }

    const avgConsumption = filteredReports.reduce((sum, r) =>
      sum + (r.calculated_consumption_rate || 0), 0
    ) / filteredReports.length;

    const avgError = filteredReports.reduce((sum, r) =>
      sum + Math.abs((r.prediction && r.prediction.error_percent) || 0), 0
    ) / filteredReports.length;

    const byVehicle = {};
    filteredReports.forEach(r => {
      if (!byVehicle[r.vehicle_id]) {
        byVehicle[r.vehicle_id] = { count: 0, totalConsumption: 0, totalError: 0 };
      }
      byVehicle[r.vehicle_id].count++;
      byVehicle[r.vehicle_id].totalConsumption += r.calculated_consumption_rate || 0;
      byVehicle[r.vehicle_id].totalError += Math.abs((r.prediction && r.prediction.error_percent) || 0);
    });

    const vehicleStats = Object.keys(byVehicle).map(vId => ({
      vehicle_id: vId,
      reports: byVehicle[vId].count,
      avg_consumption: (byVehicle[vId].totalConsumption / byVehicle[vId].count).toFixed(4),
      avg_error: (byVehicle[vId].totalError / byVehicle[vId].count).toFixed(2)
    }));

    res.json({
      filter: vehicleId || 'all',
      total_reports: filteredReports.length,
      excluded_reports: excludedCount,
      avg_consumption_rate: avgConsumption.toFixed(4),
      avg_error_percent: avgError.toFixed(2),
      by_vehicle: vehicleStats,
      recent_reports: filteredReports.slice(-Math.min(parseInt(req.query.limit) || 50, 100)).reverse().map(r => ({
        id: r.id,
        vehicle: r.vehicle_id,
        route: `${(r.route && r.route.origin) || 'N/A'} → ${(r.route && r.route.destination) || 'N/A'}`,
        distance_km: r.route ? r.route.distance_km : null,
        battery: `${(r.battery && r.battery.initial_percent != null) ? r.battery.initial_percent : 'N/A'}% → ${(r.battery && r.battery.final_percent != null) ? r.battery.final_percent : 'N/A'}%`,
        initial_percent: r.battery ? r.battery.initial_percent : null,
        final_percent: r.battery ? r.battery.final_percent : null,
        consumed_percent: r.battery ? r.battery.consumed_percent : null,
        consumption_rate: r.calculated_consumption_rate != null ? r.calculated_consumption_rate.toFixed(4) : null,
        duration_min: (r.metadata && r.metadata.duration_min != null) ? Number(r.metadata.duration_min).toFixed(1) : null,
        predicted_arrival: r.prediction ? r.prediction.estimated_arrival : null,
        error_percent: (r.prediction && r.prediction.error_percent != null) ? r.prediction.error_percent.toFixed(1) : null,
        date: r.received_at
      }))
    });

  } catch (error) {
    console.error('[CALIBRATION] ❌ Error stats:', error);
    res.status(500).json({ error: 'Error al obtener estadisticas' });
  }
});

// ==================== SISTEMA DE REPORTES DE TRÁFICO ====================

// Base de datos en memoria para reportes (en producción: usar MongoDB/PostgreSQL)
let trafficReports = [];

// Endpoint para limpiar todos los reportes (admin)
app.delete('/api/traffic-reports', (req, res) => {
  const count = trafficReports.length;
  trafficReports = [];
  console.log(`[TRAFFIC-REPORT] 🗑️ Limpiados ${count} reportes`);
  res.json({ success: true, deleted: count });
});

// Endpoint para reportar incidentes
app.post('/api/traffic-report', (req, res) => {
  try {
    const { type, lat, lon, description, severity } = req.body;
    
    // Validar datos
    if (!type || !lat || !lon) {
      return res.status(400).json({ 
        error: 'Faltan datos requeridos', 
        required: ['type', 'lat', 'lon'] 
      });
    }
    
    // Crear reporte
    const report = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      type, // 'accident', 'police', 'construction', 'hazard', 'traffic'
      lat: parseFloat(lat),
      lon: parseFloat(lon),
      description: description || '',
      severity: severity || 'medium', // 'low', 'medium', 'high'
      votes: 1, // Sistema de votación
      timestamp: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(), // Expira en 2 horas
    };
    
    trafficReports.push(report);
    
    console.log('\n========================================');
    console.log('[TRAFFIC-REPORT] 🚨 NUEVO REPORTE');
    console.log('========================================');
    console.log(`📍 Tipo: ${type}`);
    console.log(`📌 Ubicación: ${lat}, ${lon}`);
    console.log(`⚠️  Severidad: ${severity}`);
    console.log(`💬 Descripción: ${description || 'N/A'}`);
    console.log(`📊 Total reportes: ${trafficReports.length}`);
    console.log('========================================\n');
    
    res.json({
      success: true,
      message: '¡Gracias por tu reporte!',
      report_id: report.id,
      total_reports: trafficReports.length
    });
    
  } catch (error) {
    console.error('[TRAFFIC-REPORT] ❌ Error:', error);
    res.status(500).json({ 
      error: 'Error al guardar reporte',
      detail: error.message 
    });
  }
});

// Endpoint para consultar reportes cercanos
app.get('/api/traffic-reports-nearby', (req, res) => {
  try {
    const { lat, lon, radius } = req.query;
    
    if (!lat || !lon) {
      return res.status(400).json({ error: 'Faltan parámetros: lat, lon' });
    }
    
    const centerLat = parseFloat(lat);
    const centerLon = parseFloat(lon);
    const radiusKm = parseFloat(radius) || 10; // 10 km por defecto
    const now = new Date();
    
    // Filtrar reportes: cercanos y no expirados
    const nearbyReports = trafficReports.filter(report => {
      // Verificar si expiró
      if (new Date(report.expiresAt) < now) {
        return false;
      }
      
      // Calcular distancia
      const distance = haversineDistance(centerLat, centerLon, report.lat, report.lon);
      return distance <= radiusKm;
    });
    
    // Ordenar por severidad y tiempo
    const sorted = nearbyReports.sort((a, b) => {
      const severityOrder = { high: 3, medium: 2, low: 1 };
      const severityDiff = (severityOrder[b.severity] || 0) - (severityOrder[a.severity] || 0);
      if (severityDiff !== 0) return severityDiff;
      return new Date(b.timestamp) - new Date(a.timestamp);
    });
    
    res.json({
      success: true,
      count: sorted.length,
      radius_km: radiusKm,
      reports: sorted
    });
    
  } catch (error) {
    console.error('[TRAFFIC-REPORTS-NEARBY] ❌ Error:', error);
    res.status(500).json({ error: 'Error al consultar reportes' });
  }
});

// Endpoint para votar en un reporte (validar si sigue activo)
app.post('/api/traffic-report-vote', (req, res) => {
  try {
    const { report_id, vote } = req.body; // vote: 1 (confirmar) o -1 (ya no existe)
    
    const report = trafficReports.find(r => r.id === report_id);
    if (!report) {
      return res.status(404).json({ error: 'Reporte no encontrado' });
    }
    
    report.votes += vote;
    
    // Si tiene muchos votos negativos, eliminar
    if (report.votes <= -3) {
      const index = trafficReports.indexOf(report);
      trafficReports.splice(index, 1);
      console.log(`[TRAFFIC-REPORT] 🗑️  Reporte ${report_id} eliminado por votos negativos`);
    }
    
    res.json({
      success: true,
      votes: report.votes
    });
    
  } catch (error) {
    console.error('[TRAFFIC-REPORT-VOTE] ❌ Error:', error);
    res.status(500).json({ error: 'Error al votar' });
  }
});

// Limpiar reportes expirados cada hora
setInterval(() => {
  const now = new Date();
  const before = trafficReports.length;
  
  // Filtrar reportes no expirados
  for (let i = trafficReports.length - 1; i >= 0; i--) {
    if (new Date(trafficReports[i].expiresAt) < now) {
      trafficReports.splice(i, 1);
    }
  }
  
  const after = trafficReports.length;
  if (before !== after) {
    console.log(`[TRAFFIC-REPORTS] 🗑️  Limpiados ${before - after} reportes expirados. Quedan: ${after}`);
  }
}, 60 * 60 * 1000); // Cada hora


// ============================================================================
// ENDPOINTS PARA LA APP (sin /api prefix)
// ============================================================================
app.post('/traffic-reports', (req, res) => {
  try {
    const { type, latitude, longitude, description, timestamp } = req.body;
    
    if (!type || latitude == null || longitude == null) {
      return res.status(400).json({ error: 'Faltan campos requeridos' });
    }
    
    const report = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      type,
      lat: parseFloat(latitude),
      lon: parseFloat(longitude),
      description: description || '',
      severity: type.includes('Heavy') ? 'high' : 'medium',
      votes: 1,
      timestamp: timestamp || new Date().toISOString(),
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    };
    
    trafficReports.push(report);
    console.log(`[TRAFFIC-REPORTS] ✅ Nuevo: ${type} en ${latitude},${longitude} (Total: ${trafficReports.length})`);
    
    res.status(201).json({ success: true, report });
  } catch (error) {
    console.error('[TRAFFIC-REPORTS] ❌', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/traffic-reports', (req, res) => {
  try {
    const now = new Date();
    let activeReports = trafficReports.filter(r => new Date(r.expiresAt) > now);
    res.json({ success: true, reports: activeReports, total: activeReports.length });
    
    // Ordenar por timestamp DESC (más recientes primero)
    activeReports.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    
    // Limitar a 100 reportes
    activeReports = activeReports.slice(0, 100);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===== PREMIUM NOTIFICATION =====
app.post('/api/premium-notify', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Email inválido' });
    }
    const fecha = new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' });
    const html = `
      <h2>⚡ Nuevo interesado en WATTGO EV Premium</h2>
      <table style="border-collapse:collapse;font-family:sans-serif">
        <tr><td style="padding:6px 12px;font-weight:bold">Email</td><td style="padding:6px 12px">${email}</td></tr>
        <tr><td style="padding:6px 12px;font-weight:bold">Fecha</td><td style="padding:6px 12px">${fecha}</td></tr>
      </table>
    `;
    await _mailTransporter.sendMail({
      from: `"WATTGO EV" <${process.env.GMAIL_USER}>`,
      to: 'notificacion.wattgo.ev@gmail.com',
      subject: `[WATTGO EV] Interesado Premium: ${email}`,
      html,
    });
    console.log(`[PREMIUM] ✅ Notificación enviada: ${email}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[PREMIUM] ❌ Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ===== errores globales =====
process.on('uncaughtException', e => console.error('UNCAUGHT', e));
process.on('unhandledRejection', e => console.error('UNHANDLED', e));

// ======== START LISTEN ========
(async () => {
  try {
    PORT = await pickPort();
    trafficReports = trafficReports.filter(r => r.lat != null && r.lon != null);
console.log(`[STARTUP] 🗑️ Reportes sin coordenadas eliminados. Quedan: ${trafficReports.length}`);
    httpServer.listen(PORT, '0.0.0.0', () => {
      const ifaces = Object.values(os.networkInterfaces()).flat().filter(Boolean);
      const wifi = ifaces.find(i => i.family === 'IPv4' && !i.internal);
      console.log('EV backend listening:');
      console.log(' • Local (PC):   http://127.0.0.1:' + PORT);
      console.log(' • Emulador AVD: http://10.0.2.2:'   + PORT);
      if (wifi) console.log(' • LAN (Wi-Fi): http://' + wifi.address + ':' + PORT);
      console.log('Providers: routing=HERE, places=Google+MapTiler+Nominatim+Overpass, traffic=HERE');
      console.log('[WS] WebSocket server ready for real-time updates');
    });
  } catch (e) { console.error('Error arrancando el server:', e); }
})();

// ===== LIMPIEZA AUTOMÁTICA DE DATOS EXPIRADOS =====
// ===== LIMPIEZA DE CACHE DE USUARIOS =====
setInterval(() => {
  const now = Date.now();
  const oneHourAgo = now - (60 * 60 * 1000);
  let cleaned = 0;
  
  for (const [userIP, sites] of userUpdateCache.entries()) {
    for (const [siteId, data] of sites.entries()) {
      if (data.lastUpdate < oneHourAgo) {
        sites.delete(siteId);
        cleaned++;
      }
    }
    
    if (sites.size === 0) {
      userUpdateCache.delete(userIP);
    }
  }
  
  if (cleaned > 0) {
    console.log(`[SPAM] ✅ Limpiados ${cleaned} registros de usuarios antiguos`);
  }
}, 60 * 60 * 1000);

// ===== REPORTE DE CARGADOR =====
app.post('/report-charger', async (req, res) => {
  try {
    const {
      nombre,
      direccion,
      latitud,
      longitud,
      tipo_corriente,
      potencia_kw,
      cantidad_conectores,
      tipos_conector,
      foto_base64,
      notas,
      es_publico,
      operador,
      metodos_carga,
      precio_kwh_cop,
      fecha_reporte,
    } = req.body;

    // Validación básica
    if (!nombre || latitud == null || longitud == null) {
      return res.status(400).json({
        error: 'Faltan datos requeridos (nombre, latitud, longitud)'
      });
    }

    const fecha = new Date(fecha_reporte || Date.now())
      .toLocaleString('es-CO', { timeZone: 'America/Bogota' });

    const mapsUrl = `https://www.google.com/maps?q=${latitud},${longitud}`;

    const html = `
      <div style="font-family:sans-serif;max-width:600px">
        <h2 style="color:#FF6F00">⚡ Nuevo cargador reportado</h2>
        <table style="border-collapse:collapse;width:100%;border:1px solid #ddd">
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5;width:35%">📍 Nombre</td>
            <td style="padding:8px 12px">${nombre}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🏠 Dirección</td>
            <td style="padding:8px 12px">${direccion || 'Sin dirección'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🌐 Coordenadas</td>
            <td style="padding:8px 12px">${latitud}, ${longitud}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🗺️ Mapa</td>
            <td style="padding:8px 12px">
              <a href="${mapsUrl}" style="color:#1976D2">Ver en Google Maps</a>
            </td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">⚡ Tipo corriente</td>
            <td style="padding:8px 12px">${tipo_corriente || 'No especificado'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🔋 Potencia</td>
            <td style="padding:8px 12px">${potencia_kw || 'N/A'} kW</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🔌 Conectores</td>
            <td style="padding:8px 12px">${cantidad_conectores || 'N/A'} (${Array.isArray(tipos_conector) ? tipos_conector.join(', ') : (tipos_conector || 'N/A')})</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:${es_publico === false ? '#FFEBEE' : '#f5f5f5'}">🌐 Acceso</td>
            <td style="padding:8px 12px;${es_publico === false ? 'color:#C62828;font-weight:bold' : ''}">${es_publico === false ? '⚠️ PRIVADO / Conjunto cerrado' : '✅ Público'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">🏢 Operador</td>
            <td style="padding:8px 12px">${operador || 'No especificado'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">💳 Método de carga</td>
            <td style="padding:8px 12px">${Array.isArray(metodos_carga) && metodos_carga.length ? metodos_carga.join(', ') : 'No especificado'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">💰 Precio kWh</td>
            <td style="padding:8px 12px">${precio_kwh_cop ? '$' + precio_kwh_cop + ' COP' : 'No especificado'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">📝 Notas</td>
            <td style="padding:8px 12px">${notas || 'Sin notas'}</td>
          </tr>
          <tr>
            <td style="padding:8px 12px;font-weight:bold;background:#f5f5f5">📅 Fecha</td>
            <td style="padding:8px 12px">${fecha}</td>
          </tr>
        </table>
      </div>
    `;

    await _mailTransporter.sendMail({
      from: `"WATTGO EV" <${process.env.GMAIL_USER}>`,
      to: 'notificacion.wattgo.ev@gmail.com',
      subject: `[WATTGO EV] Nuevo cargador: ${nombre}`,
      html,
      attachments: foto_base64 ? [{
        filename: `cargador_${(nombre || 'reporte').replace(/[^a-z0-9]/gi, '_')}.jpg`,
        content: foto_base64,
        encoding: 'base64',
      }] : [],
    });

    console.log(`[REPORT-CHARGER] ✅ Reporte recibido: ${nombre} (${latitud}, ${longitud})`);
    res.json({ success: true, message: 'Reporte enviado correctamente' });
  } catch (err) {
    console.error('[REPORT-CHARGER] ❌ Error:', err.message);
    res.status(500).json({ error: 'Error al procesar el reporte' });
  }
});
// 🆕 Endpoint para limpiar cache de elevación (útil para desarrollo)
app.post("/admin/clear-elevation-cache", (req, res) => {
  const size = elevationCache.size;
  elevationCache.clear();
  console.log(`[ADMIN] 🗑️  Cache de elevación limpiado (${size} entradas)`);
  res.json({ cleared: size, message: "Cache limpiado exitosamente" });
});

app.post("/admin/clear-search-cache", (req, res) => {
  const size = searchCache.size;
  searchCache.clear();
  console.log(`[ADMIN] 🗑️  Cache de búsqueda limpiado (${size} entradas)`);
  res.json({ cleared: size, message: "Search cache limpiado" });
});


// 🆕 ENDPOINT DELETE - Limpiar reportes corruptos
app.delete('/traffic-reports', (req, res) => {
  try {
    const { invalidOnly } = req.query;
    
    if (invalidOnly === 'true') {
      const before = trafficReports.length;
      for (let i = trafficReports.length - 1; i >= 0; i--) {
        if (trafficReports[i].lat == null || trafficReports[i].lon == null) {
          trafficReports.splice(i, 1);
        }
      }
      const deleted = before - trafficReports.length;
      console.log(`[DELETE] 🗑️  Eliminados ${deleted} reportes sin coordenadas`);
      return res.json({ success: true, deleted, remaining: trafficReports.length });
    } else {
      const deleted = trafficReports.length;
      trafficReports.length = 0;
      console.log(`[DELETE] 🗑️  Eliminados TODOS (${deleted})`);
      return res.json({ success: true, deleted });
    }
  } catch (error) {
    console.error('[DELETE] ❌', error);
    res.status(500).json({ error: error.message });
  }
});

// ==================== PRECIOS DE CARGA EN TIEMPO REAL ====================

let chargingPrices = []; // En memoria (futuro: base de datos)

// Reportar precio de carga
app.post('/api/charging-price', (req, res) => {
  try {
    const { siteId, siteName, pricePerKwh, connectorType, paymentMethod, notes } = req.body;
    
    if (!siteId || !pricePerKwh) {
      return res.status(400).json({ error: 'siteId y pricePerKwh son requeridos' });
    }
    
    const price = parseFloat(pricePerKwh);
    if (isNaN(price) || price <= 0 || price > 10000) {
      return res.status(400).json({ error: 'Precio inválido' });
    }
    
    const report = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      siteId,
      siteName: siteName || 'Desconocido',
      pricePerKwh: price,
      connectorType: connectorType || 'DC',
      paymentMethod: paymentMethod || null,
      notes: notes || null,
      timestamp: new Date().toISOString(),
      votes: 1,
      confirmed: true,
    };
    
    chargingPrices.push(report);
    
    // Mantener máximo 1000 reportes
    if (chargingPrices.length > 1000) {
      chargingPrices = chargingPrices.slice(-500);
    }
    
    console.log('========================================');
    console.log('[CHARGING-PRICE] 💰 NUEVO PRECIO');
    console.log('========================================');
    console.log(`📍 Estación: ${siteName} (${siteId})`);
    console.log(`💵 Precio: $${price} COP/kWh`);
    console.log(`🔌 Conector: ${connectorType}`);
    console.log(`📊 Total reportes: ${chargingPrices.length}`);
    console.log('========================================');
    
    res.json({ success: true, report });
  } catch (error) {
    console.error('[CHARGING-PRICE] ❌ Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Obtener precios de una estación
app.get('/api/charging-prices/:siteId', (req, res) => {
  try {
    const { siteId } = req.params;
    const { limit } = req.query;
    const maxResults = parseInt(limit) || 10;
    
    // Filtrar por estación, ordenar por más reciente
    const prices = chargingPrices
      .filter(p => p.siteId === siteId)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, maxResults);
    
    // Calcular promedio de los últimos 5 reportes
    const recent = prices.slice(0, 5);
    const avgPrice = recent.length > 0 
      ? recent.reduce((sum, p) => sum + p.pricePerKwh, 0) / recent.length 
      : null;
    
    // Precio más reciente
    const latestPrice = prices.length > 0 ? prices[0] : null;
    
    res.json({
      success: true,
      siteId,
      count: prices.length,
      avgPrice: avgPrice ? Math.round(avgPrice) : null,
      latestPrice,
      prices,
    });
  } catch (error) {
    console.error('[CHARGING-PRICES] ❌ Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Obtener precios de múltiples estaciones (para mostrar en mapa)
app.get('/api/charging-prices', (req, res) => {
  try {
    // Agrupar por siteId, devolver el precio promedio reciente de cada una
    const grouped = {};
    
    for (const p of chargingPrices) {
      if (!grouped[p.siteId]) {
        grouped[p.siteId] = [];
      }
      grouped[p.siteId].push(p);
    }
    
    const summary = Object.entries(grouped).map(([siteId, prices]) => {
      const sorted = prices.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
      const recent = sorted.slice(0, 5);
      const avg = recent.reduce((sum, p) => sum + p.pricePerKwh, 0) / recent.length;
      
      return {
        siteId,
        siteName: sorted[0].siteName,
        avgPrice: Math.round(avg),
        latestPrice: sorted[0].pricePerKwh,
        lastUpdated: sorted[0].timestamp,
        reportCount: prices.length,
      };
    });
    
    res.json({ success: true, stations: summary });
  } catch (error) {
    console.error('[CHARGING-PRICES] ❌ Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Votar precio (confirmar/negar)
app.post('/api/charging-price-vote', (req, res) => {
  try {
    const { priceId, vote } = req.body; // vote: 1 (confirmar) o -1 (negar)
    
    const price = chargingPrices.find(p => p.id === priceId);
    if (!price) {
      return res.status(404).json({ error: 'Precio no encontrado' });
    }
    
    price.votes = (price.votes || 1) + (vote === 1 ? 1 : -1);
    
    // Si tiene muchos votos negativos, marcarlo como no confiable
    if (price.votes <= -3) {
      price.confirmed = false;
    }
    
    res.json({ success: true, votes: price.votes, confirmed: price.confirmed });
  } catch (error) {
    console.error('[CHARGING-PRICE-VOTE] ❌ Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Geocoding: primero Colombia; si no hay resultados, reintenta sin pais (Ecuador, Peru, etc.)
async function geoGet(url, config) {
  const r = await axios.get(url, config);
  const p = config && config.params;
  if (!p || !p.components || ((r.data && r.data.results) || []).length > 0) return r;
  const p2 = { ...p, address: String(p.address || '').replace(/, Colombia$/, '') };
  delete p2.components;
  delete p2.region;
  console.log('[SEARCH] Sin resultados en Colombia, reintentando sin pais: ' + p2.address);
  return axios.get(url, { ...config, params: p2 });
}

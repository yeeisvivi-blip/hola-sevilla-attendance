import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.102.0/+esm';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const app = $('#app');
const config = window.HOLA_CONFIG || {};
const MADRID_TZ = config.timezone || 'Europe/Madrid';
const KIOSK_STORAGE = 'holaSevillaKioskV1';
const LANG_STORAGE = 'holaSevillaLanguage';
const PUNCH_CACHE_STORAGE = 'holaSevillaRecentPunchesV1';
const FUNCTION_RELEASES = {
  'admin-api': '2026.12.30.1',
  'kiosk-punch': '2026.12.30.1',
  'gps-punch': '2026.12.30.1',
};
const SCHEDULE_REQUEST_TYPES = ['sick_leave', 'absence', 'annual_leave', 'day_off'];
const PUNCH_REQUEST_EVENTS = ['clock_in', 'break_start', 'break_end', 'clock_out'];
const MIN_STORE_GPS_RADIUS_M = 20;
const MAX_STORE_GPS_RADIUS_M = 1000;
const SCHEDULE_START_MONTH = '2026-09';
const WEEKLY_SHIFT_PRESETS = [
  ['09:45', '16:45'],
  ['10:00', '17:00'],
  ['11:00', '18:00'],
  ['13:00', '20:00'],
  ['15:30', '22:30'],
];
const REQUEST_TIMEOUT_MS = 20_000;
const BUILD_VERSION = '20261230-automatic-requests1';

function withTimeout(promise, timeoutMs = REQUEST_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const configured = /^https:\/\/[^/]+\.supabase\.co$/.test(config.supabaseUrl || '')
  && String(config.supabasePublishableKey || '').startsWith('sb_publishable_');

const client = configured
  ? createClient(config.supabaseUrl, config.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  : null;

const state = {
  lang: localStorage.getItem(LANG_STORAGE) || (navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'es'),
  entry: 'employee',
  session: null,
  profile: null,
  view: 'home',
  data: {},
  kiosk: readJSON(KIOSK_STORAGE, null),
  kioskEmployees: [],
  kioskStore: null,
  kioskSelected: null,
  kioskSuccess: null,
  health: null,
  busy: false,
  scheduleMonth: null,
  scheduleEmployeeId: null,
  attendanceMonth: null,
  employeeAttendanceMonth: null,
  employeeScheduleMonth: null,
};

let kioskResetTimer;

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

function rememberConfirmedPunch(eventType, occurredAt, storeId = null) {
  if (!state.profile?.user_id || !occurredAt) return;
  const workDate = madridDate(new Date(occurredAt));
  const current = readJSON(PUNCH_CACHE_STORAGE, []);
  const retained = Array.isArray(current) ? current.filter((item) =>
    item?.employee_id && item?.work_date >= addDays(madridDate(), -2)
    && !(item.employee_id === state.profile.user_id && item.work_date === workDate && item.event_type === eventType)
  ) : [];
  retained.push({
    employee_id: state.profile.user_id,
    store_id: storeId || null,
    work_date: workDate,
    event_type: eventType,
    occurred_at: occurredAt,
  });
  localStorage.setItem(PUNCH_CACHE_STORAGE, JSON.stringify(retained.slice(-24)));
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function L(zh, es) { return state.lang === 'zh' ? zh : es; }
function setLang(lang) {
  state.lang = lang === 'zh' ? 'zh' : 'es';
  localStorage.setItem(LANG_STORAGE, state.lang);
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'es';
  renderCurrent();
}

let toastTimer;
function toast(message, error = false) {
  const element = $('#toast');
  clearTimeout(toastTimer);
  element.textContent = message;
  element.style.background = error ? '#8f332f' : '#15221e';
  element.classList.add('show');
  toastTimer = setTimeout(() => element.classList.remove('show'), 3200);
}

function errorText(error) {
  const code = String(error?.code || error?.message || error?.error || error || 'UNKNOWN_ERROR');
  const maximumM = Number(error?.maximumM);
  if (code === 'OUTSIDE_AUTHORIZED_AREA' && Number.isFinite(maximumM) && maximumM > 0) {
    return L(`你不在该店铺中心 ${maximumM} 米内，不能打卡`, `Estás fuera del radio de ${maximumM} m de la tienda. No puedes fichar`);
  }
  const messages = {
    INVALID_LOGIN_CREDENTIALS: L('手机号或密码不正确', 'Teléfono o contraseña incorrectos'),
    INVALID_PHONE: L('手机号格式不正确，请填写完整号码，例如 +34 600 000 000', 'El teléfono no es válido. Usa el formato completo, por ejemplo +34 600 000 000'),
    INVALID_NIF: L('NIF／NIE格式不正确', 'El NIF / NIE no es válido'),
    INVALID_EMAIL: L('邮箱格式不正确', 'El correo electrónico no es válido'),
    INVALID_ADDRESS: L('请填写完整地址', 'Escribe la dirección completa'),
    INVALID_PIN: L('个人PIN不正确', 'PIN personal incorrecto'),
    PIN_MUST_BE_6_DIGITS: L('PIN必须是6位数字', 'El PIN debe tener 6 cifras'),
    PIN_NOT_CONFIGURED: L('该员工尚未设置PIN，请由VIVI重设PIN', 'Este empleado no tiene PIN. VIVI debe restablecerlo'),
    PIN_TEMPORARILY_LOCKED: L('PIN错误次数过多，请15分钟后重试', 'Demasiados intentos. Prueba en 15 minutos'),
    NOT_ASSIGNED_TO_THIS_STORE: L('你今天未被安排在此店', 'Hoy no estás asignado a esta tienda'),
    INVALID_EVENT_SEQUENCE: L('打卡顺序不正确，请刷新后重试', 'Secuencia de fichaje incorrecta'),
    INVALID_INPUT: L('填写的信息不完整或格式不正确', 'Faltan datos o el formato no es válido'),
    INVALID_TIME_RANGE: L('结束时间必须晚于开始时间', 'La hora final debe ser posterior a la inicial'),
    INVALID_WORKDATE: L('请输入有效日期，例如 2027-01-05', 'Escribe una fecha válida, por ejemplo 2027-01-05'),
    INVALID_TIME: L('请输入有效的24小时制时间，例如 09:45', 'Escribe una hora válida en formato de 24 horas, por ejemplo 09:45'),
    INVALID_LOCAL_TIME: L('这个时间因夏令时切换在塞维利亚不存在，请输入其他时间', 'Esa hora no existe en Sevilla por el cambio horario. Indica otra hora'),
    INVALID_SCHEDULE_TIME: L('排班结束时间必须晚于开始时间', 'El fin del turno debe ser posterior al inicio'),
    INVALID_MONTH: L('请输入有效的年份和月份（1–12）', 'Escribe un año y un mes válidos (1–12)'),
    INVALID_WEEK_PATTERN: L('请检查一周模板，每个工作日都要填写正确的店铺和时间', 'Revisa la plantilla semanal: cada día laborable necesita tienda y horario válidos'),
    INVALID_SCHEDULE_KIND: L('请选择工作、休息或年假', 'Selecciona trabajo, descanso o vacaciones'),
    ANNUAL_LEAVE_LIMIT_REACHED: L('该员工本年度已达到30天年假上限', 'Este empleado ya ha alcanzado el límite anual de 30 días de vacaciones'),
    NO_PREVIOUS_ROSTER: L('这位员工上月没有可复制的常规排班。可以改用周模板。', 'El empleado no tiene turnos ordinarios para copiar del mes anterior. Puedes usar la plantilla semanal.'),
    NO_SCHEDULE_TODAY: L('今天没有已发布的排班，不能打卡', 'No hay horario publicado para hoy. No puedes fichar'),
    SCHEDULE_DAY_OFF: L('今天是排班休息日或年假，不能打卡', 'Hoy es día libre o de vacaciones según el horario. No puedes fichar'),
    INVALID_CORRECTION: L('请至少填写一个有效的修正时间', 'Indica al menos una hora válida para corregir'),
    INVALID_CORRECTION_KIND: L('请选择有效的考勤处理类型', 'Selecciona un tipo de corrección válido'),
    INVALID_ABSENCE_TIMES: L('登记缺勤时不应填写打卡时间', 'No introduzcas horas al registrar una ausencia'),
    NO_GPS_PERMISSION: L('当前没有有效的手机GPS打卡授权', 'No tienes autorización GPS vigente'),
    NO_ALLOWED_EVENTS: L('请至少选择一种允许的GPS打卡动作', 'Selecciona al menos un tipo de fichaje GPS'),
    OUTSIDE_AUTHORIZED_AREA: L('你不在该店铺设置的范围内，不能打卡', 'Estás fuera del radio configurado para la tienda. No puedes fichar'),
    INVALID_RADIUS: L('请输入 40 至 2000 米之间的偶数直径', 'Introduce un diámetro par entre 40 y 2000 m'),
    LOCATION_NOT_ACCURATE_ENOUGH: L('定位精度不足，请到开阔位置重试', 'La ubicación no es suficientemente precisa'),
    LOCATION_PERMISSION_DENIED: L('浏览器没有定位权限，请在地址栏允许位置权限', 'El navegador no tiene permiso de ubicación. Actívalo en la barra de direcciones'),
    LOCATION_UNAVAILABLE: L('暂时无法取得准确位置，请打开手机定位后重试', 'No se pudo obtener la ubicación. Activa el GPS e inténtalo de nuevo'),
    STORE_GPS_NOT_CONFIGURED: L('VIVI尚未为该店配置有效的GPS坐标和范围', 'La tienda no tiene coordenadas y radio GPS válidos'),
    STORE_NOT_FOUND: L('店铺不存在，请刷新后重试', 'La tienda no existe. Actualiza e inténtalo de nuevo'),
    STORE_NOT_ACTIVE: L('该店铺已停用，不能执行此操作', 'La tienda está desactivada'),
    EMPLOYEE_DISABLED: L('账号已停用，请联系VIVI', 'Cuenta desactivada. Contacta con VIVI'),
    EMPLOYEE_NOT_ACTIVE: L('该员工不存在或已停用', 'El empleado no existe o está desactivado'),
    DELETE_REQUIRES_DEACTIVATION: L('请先停用该员工，再删除误建账号', 'Desactiva primero al empleado antes de eliminar la cuenta errónea'),
    EMPLOYEE_HAS_RECORDS: L('该员工已有排班、打卡、GPS授权、申请或修正记录，只能停用，不能删除', 'Este empleado ya tiene registros. Solo se puede desactivar, no eliminar'),
    EMPLOYEE_NOT_FOUND: L('员工账号不存在，可能已被删除', 'La cuenta no existe o ya fue eliminada'),
    EMPLOYEE_DELETE_FAILED: L('账号删除失败，请确认该员工没有任何正式记录', 'No se pudo eliminar. Comprueba que no tenga registros oficiales'),
    DEVICE_DISABLED: L('此店铺电脑未授权或已停用', 'Este ordenador no está autorizado'),
    DEVICE_DENIED: L('此电脑凭证不正确，请由VIVI重新绑定', 'La credencial de este ordenador no es válida. VIVI debe vincularlo de nuevo'),
    DEVICE_REQUIRED: L('此电脑尚未绑定店铺', 'Este ordenador todavía no está vinculado'),
    CAMERA_PERMISSION_DENIED: L('必须允许摄像头权限才能完成上下班打卡', 'Debes permitir el acceso a la cámara para fichar la entrada o la salida'),
    CAMERA_UNAVAILABLE: L('无法使用电脑摄像头，请检查后重试，或使用本人手机在店铺设置的范围内打卡', 'No se puede usar la cámara. Compruébala o ficha con tu móvil dentro del radio de la tienda'),
    CAMERA_CANCELLED: L('已取消拍照，本次打卡没有提交', 'Foto cancelada. El fichaje no se ha enviado'),
    PHOTO_REQUIRED: L('上下班打卡必须拍摄现场照片', 'La entrada y la salida requieren una foto en el momento'),
    PHOTO_INVALID: L('现场照片无效，请重新拍摄', 'La foto no es válida. Hazla de nuevo'),
    PHOTO_STALE: L('照片已超时，请重新拍摄', 'La foto ha caducado. Hazla de nuevo'),
    PHOTO_TOO_LARGE: L('照片文件过大，请重新拍摄', 'La foto es demasiado grande. Hazla de nuevo'),
    PHOTO_UPLOAD_FAILED: L('照片上传失败，本次打卡未记录，请检查网络后重试', 'No se pudo subir la foto y el fichaje no se registró. Comprueba la red'),
    PHOTO_STORAGE_UNAVAILABLE: L('照片存储暂时不可用，本次打卡未记录', 'El almacenamiento de fotos no está disponible y el fichaje no se registró'),
    PHOTO_NOT_FOUND: L('照片不存在或已超过30天自动删除', 'La foto no existe o se eliminó automáticamente después de 30 días'),
    REQUEST_ALREADY_REVIEWED: L('该申请已处理，请刷新查看最新状态', 'La solicitud ya fue revisada. Actualiza para ver el estado'),
    REQUEST_DAY_HAS_PUNCHES: L('该日已有打卡或已核实工时，未批准整日申请。请先核对当天记录。', 'Ya hay fichajes u horas verificadas ese día. Comprueba el registro antes de aprobar la solicitud de día completo.'),
    REQUEST_PUNCH_ALREADY_EXISTS: L('这个打卡项目已有不同的时间，未自动覆盖。请先核对当天记录。', 'Ya existe un fichaje de ese tipo con otra hora. No se ha sustituido; comprueba el registro.'),
    REQUEST_NON_WORK_DAY: L('该日已登记为非工作日，不能自动补打卡。请先核对排班。', 'Ese día está registrado como no laborable. Comprueba el horario antes de corregir el fichaje.'),
    REQUEST_TIME_IN_FUTURE: L('实际打卡时间不能晚于现在。', 'La hora real del fichaje no puede estar en el futuro.'),
    REQUEST_STORE_REQUIRED: L('该天没有排班，也没有可用的所属店铺，请先设置员工所属店铺。', 'No hay turno ni tienda habitual disponible para ese día. Asigna primero una tienda al empleado.'),
    RECORD_NOT_FOUND: L('记录不存在或已发生变化，请刷新后重试', 'El registro no existe o ha cambiado. Actualiza e inténtalo de nuevo'),
    UNAUTHENTICATED: L('登录已过期，请重新登录', 'La sesión ha caducado. Inicia sesión de nuevo'),
    SESSION_EXPIRED: L('登录已过期，请重新登录', 'La sesión ha caducado. Inicia sesión de nuevo'),
    FORBIDDEN: L('当前账号没有执行此操作的权限', 'Esta cuenta no tiene permiso para realizar esta acción'),
    NETWORK_ERROR: L('无法连接服务器，请检查网络后重试', 'No se pudo conectar con el servidor. Comprueba la red'),
    REQUEST_TIMEOUT: L('服务器响应超时，请稍后重试', 'El servidor tardó demasiado. Inténtalo de nuevo'),
    INVALID_SERVER_RESPONSE: L('服务器返回异常，请刷新后重试', 'Respuesta no válida del servidor. Actualiza e inténtalo de nuevo'),
    DATA_LOAD_FAILED: L('数据加载失败，请检查网络并刷新', 'No se pudieron cargar los datos. Comprueba la red y actualiza'),
    PGRST202: L('缺少审计修复函数，请先执行配套SQL', 'Falta la función de corrección. Ejecuta primero el SQL de reparación'),
    MULTIPLE_CORRECTIONS_REQUIRE_SCHEMA_REVIEW: L('当天有多条修正记录，需要检查数据库结构', 'Hay varias correcciones para el día; revisa el esquema de la base de datos'),
    CORRECTION_KIND_REQUIRES_SCHEMA_REVIEW: L('当前记录的修正类型需要检查数据库结构', 'El tipo de corrección requiere revisar el esquema'),
    INVALID_CORRECTION_KIND: L('当前后端暂不支持此修正类型', 'El servidor no admite este tipo de corrección'),
    OPERATION_FAILED: L('操作未完成，请刷新后重试', 'La operación no se completó. Actualiza e inténtalo de nuevo'),
  };
  const normalized = code.toUpperCase().replace(/\s+/g, '_');
  if (messages[normalized]) return messages[normalized];
  const messageCode = String(error?.message || '').toUpperCase().replace(/\s+/g,'_');
  if (messages[messageCode]) return messages[messageCode];
  if (/FAILED TO (SEND|FETCH)|FAILED TO FETCH|NETWORK|LOAD FAILED/i.test(code)) return messages.NETWORK_ERROR;
  if (/JWT|TOKEN.*EXPIRED|SESSION.*EXPIRED/i.test(code)) return messages.SESSION_EXPIRED;
  const detail = [code, error?.message, error?.error].filter(Boolean).join(' ');
  if (normalized === 'PHONE_EXISTS' || normalized === 'PHONE_ALREADY_EXISTS' || normalized === 'PHONE_EXISTS_IN_AUTH'
    || (/phone/i.test(detail) && /DUPLICATE|ALREADY (REGISTERED|EXISTS)|UNIQUE CONSTRAINT/i.test(detail))) {
    return L('手机号已存在，请检查是否重复创建', 'El teléfono ya existe. Comprueba si la cuenta está duplicada');
  }
  if (/requests_one_pending_(?:schedule_request|punch_event)/i.test(detail)) {
    return L('这个日期已有同类申请待审批。', 'Ya hay una solicitud de este tipo pendiente para esa fecha.');
  }
  if (normalized === '23505' || /DUPLICATE|ALREADY (REGISTERED|EXISTS)|UNIQUE CONSTRAINT/i.test(detail)) {
    return L('保存失败：记录存在唯一性冲突，请检查后台约束（23505）', 'No se pudo guardar: conflicto de unicidad. Revisa las restricciones del servidor (23505)');
  }
  if (normalized === '23502' || /null value.*not-null constraint/i.test(detail)) {
    return L('保存失败：数据库不允许必填字段为空，请检查排班字段约束（23502）', 'No se pudo guardar: un campo obligatorio está vacío. Revisa las restricciones del horario (23502)');
  }
  if (normalized === '23514' || /violates check constraint/i.test(detail)) {
    return L('保存失败：数据不符合数据库校验规则（23514）', 'No se pudo guardar: los datos incumplen una restricción de validación (23514)');
  }
  if (normalized === '42P10' || /no unique or exclusion constraint matching/i.test(detail)) {
    return L('保存失败：数据库缺少保存操作所需的唯一约束（42P10）', 'No se pudo guardar: falta la restricción única necesaria para esta operación (42P10)');
  }
  if (normalized.startsWith('INVALID_')) return messages.INVALID_INPUT;
  console.error('Unhandled application error:', error);
  return messages.OPERATION_FAILED;
}

function normalizedErrorCode(error) {
  return String(error?.code || error?.message || error?.error || error || 'UNKNOWN_ERROR').toUpperCase().replace(/\s+/g, '_');
}

function forgetKioskIfInvalid(error) {
  const code = normalizedErrorCode(error);
  if (!['DEVICE_DISABLED', 'DEVICE_DENIED', 'DEVICE_REQUIRED'].includes(code)) return false;
  localStorage.removeItem(KIOSK_STORAGE);
  state.kiosk = null;
  return true;
}

function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 9) digits = `34${digits}`;
  return digits ? `+${digits}` : '';
}

function loginEmailFromPhone(value) {
  const digits = normalizePhone(value).replace(/\D/g, '');
  return `p${digits}@attendance.invalid`;
}

function madridDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: MADRID_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function madridDisplay(date = new Date(), withSeconds = false) {
  return new Intl.DateTimeFormat(state.lang === 'zh' ? 'zh-CN' : 'es-ES', {
    timeZone: MADRID_TZ,
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    ...(withSeconds ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : {}),
  }).format(date);
}

function timeText(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('es-ES', { timeZone: MADRID_TZ, hour: '2-digit', minute: '2-digit' }).format(date);
}

function dateText(value) {
  if (!value) return '—';
  const date = new Date(`${String(value).slice(0, 10)}T12:00:00Z`);
  return new Intl.DateTimeFormat(state.lang === 'zh' ? 'zh-CN' : 'es-ES', {
    timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short',
  }).format(date);
}

function attendanceSchedule(item) {
  return item?.display_schedule || (state.data.schedules || []).find((schedule) => schedule.employee_id === item?.employee_id
    && schedule.work_date === item?.work_date && scheduleKind(schedule) === 'work') || null;
}

function countedStart(item) {
  if (!item?.clock_in) return null;
  const clockIn = new Date(item.clock_in);
  if (Number.isNaN(clockIn.getTime())) return null;
  return clockIn;
}

function countedWorkMinutes(item, schedule = attendanceSchedule(item)) {
  if (!item?.clock_in || !item?.clock_out) return null;
  const hasBreakStart = Boolean(item.break_start);
  const hasBreakEnd = Boolean(item.break_end);
  if (hasBreakStart !== hasBreakEnd) return null;
  const start = countedStart(item, schedule);
  const clockIn = new Date(item.clock_in);
  const end = new Date(item.clock_out);
  if (!start || [clockIn, end].some((value) => Number.isNaN(value.getTime())) || end < start) return null;
  const presenceMinutes = Math.round((end - start) / 60000);
  if (!hasBreakStart) return Math.max(0, presenceMinutes);
  const breakStart = new Date(item.break_start);
  const breakEnd = new Date(item.break_end);
  if ([breakStart, breakEnd].some((value) => Number.isNaN(value.getTime()))) return null;
  if (clockIn > breakStart || breakStart > breakEnd || breakEnd > end || end < start) return null;
  const countedBreakStart = breakStart < start ? start : breakStart;
  const breakMinutes = breakEnd <= countedBreakStart ? 0 : Math.round((breakEnd - countedBreakStart) / 60000);
  return Math.max(0, presenceMinutes - breakMinutes);
}

function shiftDurationText(item, schedule = attendanceSchedule(item)) {
  const minutes = countedWorkMinutes(item, schedule);
  if (minutes === null) return '—';
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function breakDurationText(item) {
  if (!item?.break_start && !item?.break_end) return '0m';
  if (!item?.break_start || !item?.break_end) return '—';
  const minutes = Math.max(0, Math.round((new Date(item.break_end) - new Date(item.break_start)) / 60000));
  return `${minutes}m`;
}

function addDays(dateString, amount) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function monthLastDate(monthString) {
  const [year, month] = String(monthString).split('-').map(Number);
  if (!year || month < 1 || month > 12) return '';
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

function monthDates(monthString) {
  const lastDate = monthLastDate(monthString);
  if (!lastDate) return [];
  return Array.from({ length: Number(lastDate.slice(-2)) }, (_, index) => monthString + '-' + String(index + 1).padStart(2, '0'));
}

function currentScheduleMonth() {
  return currentCalendarMonth('scheduleMonth');
}

function currentCalendarMonth(key) {
  return state[key] || madridDate().slice(0, 7);
}

function inputText(value) {
  return String(value ?? '').normalize('NFKC').trim();
}

function normalizeManualDate(value) {
  const text = inputText(value);
  if (!text) return '';
  const yearFirst = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/) || text.match(/^(\d{4})(\d{2})(\d{2})$/);
  const dayFirst = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (!yearFirst && !dayFirst) return null;
  const [year, month, day] = yearFirst ? yearFirst.slice(1) : [dayFirst[3], dayFirst[2], dayFirst[1]];
  if (Number(year) < 1000) return null;
  const date = [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
  const parsed = new Date(date + 'T00:00:00Z');
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function normalizeManualTime(value) {
  const text = inputText(value);
  if (!text) return '';
  const parts = text.match(/^(\d{1,2}):?(\d{2})$/);
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) return null;
  return parts[1].padStart(2, '0') + ':' + parts[2];
}

function manualField(kind, { id, value = '', required = false, disabled = false, extra = '' } = {}) {
  const sample = kind === 'date' ? '2027-01-05' : '09:45';
  const hint = kind === 'date'
    ? L('例如 20270105、2027-01-05 或 05/01/2027', 'Por ejemplo, 20270105, 2027-01-05 o 05/01/2027')
    : L('例如 0945 或 09:45（24小时制）', 'Por ejemplo, 0945 o 09:45 (formato de 24 horas)');
  return `<input ${id ? `id="${escapeHTML(id)}" ` : ''}type="text" inputmode="numeric" autocomplete="off" data-manual="${kind}" placeholder="${sample}" title="${escapeHTML(hint)}" value="${escapeHTML(value)}" ${extra}${required ? ' required' : ''}${disabled ? ' disabled' : ''}>`;
}

function normalizedFieldValue(field) {
  return field.dataset.manual === 'date' ? normalizeManualDate(field.value) : normalizeManualTime(field.value);
}

function readManualField(field, { min, max } = {}) {
  const value = normalizedFieldValue(field);
  if (value === null || (!value && field.required) || (value && ((min && value < min) || (max && value > max)))) {
    field.setAttribute('aria-invalid', 'true');
    throw new Error(field.dataset.manual === 'date' ? 'INVALID_WORKDATE' : 'INVALID_TIME');
  }
  field.removeAttribute('aria-invalid');
  field.value = value;
  return value;
}

function bindManualFields(root) {
  $$('[data-manual]', root).forEach((field) => {
    field.addEventListener('input', () => field.removeAttribute('aria-invalid'));
    field.addEventListener('change', () => {
      try { readManualField(field); } catch { /* Leave invalid text available for editing. */ }
    });
  });
}

function bindDateTarget(field, load) {
  field.addEventListener('change', load);
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void load();
    }
  });
}

function renderCalendarMonthPicker(id, month) {
  const [year, number] = month.split('-');
  return '<div class="calendar-month-picker" id="' + id + '" data-month="' + month + '"><div class="calendar-month-parts">'
    + '<label>' + L('年份', 'Año') + '<input data-calendar-year type="text" inputmode="numeric" autocomplete="off" maxlength="4" value="' + year + '" aria-describedby="' + id + 'Hint"></label>'
    + '<label>' + L('月份', 'Mes') + '<input data-calendar-month type="text" inputmode="numeric" autocomplete="off" maxlength="2" value="' + number + '" aria-describedby="' + id + 'Hint"></label>'
    + '</div><small id="' + id + 'Hint">' + L('输入年月后，按回车或移出输入区即可切换。', 'Escribe año y mes y pulsa Intro o sal de los campos.') + '</small><small data-calendar-status role="status"></small></div>';
}

function typedCalendarMonth(picker) {
  if (!picker) return null;
  const year = inputText($('[data-calendar-year]', picker).value);
  const month = inputText($('[data-calendar-month]', picker).value);
  return /^\d{4}$/.test(year) && Number(year) >= 1000 && /^\d{1,2}$/.test(month) && Number(month) >= 1 && Number(month) <= 12
    ? year + '-' + month.padStart(2, '0') : null;
}

function appliedCalendarMonth(id) {
  const picker = $('#' + id);
  const month = typedCalendarMonth(picker);
  return month && picker.dataset.loading !== 'true' && picker.dataset.month === month ? month : null;
}

function bindCalendarMonth(id, key, pastOnly = false) {
  const picker = $('#' + id);
  if (!picker) return;
  const fields = $$('input', picker);
  const status = $('[data-calendar-status]', picker);
  const showError = (message) => {
    status.textContent = message;
    status.classList.toggle('calendar-month-error', Boolean(message));
  };
  const setFields = (month) => {
    const [year, number] = month.split('-');
    [fields[0].value, fields[1].value] = [year, number];
  };
  const actionButtons = id === 'weeklyMonthPicker'
    ? [$('#weeklyScheduleForm button[type="submit"]'), $('#quickWeeklyRoster'), $('#quickPreviousRoster')]
    : id === 'reportMonthPicker' ? [$('#previewEmployeeReport'), $('#exportCsv')] : [];
  const view = state.view;
  const commit = async () => {
    if (!picker.isConnected || picker.dataset.loading === 'true') return;
    const month = typedCalendarMonth(picker);
    if (!month) { showError(errorText('INVALID_MONTH')); return; }
    if (pastOnly && month > madridDate().slice(0, 7)) {
      showError(L('考勤只可查看本月或更早的月份。', 'Solo puedes consultar el mes actual o uno anterior.'));
      return;
    }
    setFields(month);
    showError('');
    if (month === picker.dataset.month) return;
    picker.dataset.loading = 'true';
    picker.setAttribute('aria-busy', 'true');
    fields.forEach((field) => { field.disabled = true; });
    const disabledBefore = actionButtons.filter(Boolean).map((button) => [button, button.disabled]);
    disabledBefore.forEach(([button]) => { button.disabled = true; });
    status.textContent = L('正在加载所选月份…', 'Cargando el mes seleccionado…');
    let previous;
    let changed = false;
    try {
      if (portalReloadPromise) await portalReloadPromise.catch(() => {});
      if (!state.profile || state.view !== view) return;
      previous = state[key];
      state[key] = month;
      changed = true;
      await reloadPortal();
    } catch (error) {
      if (changed && state[key] === month) state[key] = previous;
      if (picker.isConnected) { setFields(picker.dataset.month); showError(errorText(error)); }
      else if (state.profile) { renderPortal(); toast(errorText(error), true); }
    } finally {
      delete picker.dataset.loading;
      picker.removeAttribute('aria-busy');
      fields.forEach((field) => { field.disabled = false; });
      disabledBefore.forEach(([button, disabled]) => { button.disabled = disabled; });
    }
  };
  picker.addEventListener('input', () => showError(''));
  picker.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void commit(); }
  });
  picker.addEventListener('focusout', (event) => {
    if (!picker.contains(event.relatedTarget)) void commit();
  });
}

function madridTimeValue(value, fallback) {
  if (!value) return fallback;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: MADRID_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date);
}

function madridLocalToIso(dateString, timeString) {
  const [year, month, day] = dateString.split('-').map(Number);
  const [hour, minute] = timeString.split(':').map(Number);
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let count = 0; count < 3; count += 1) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: MADRID_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(guess));
    const get = (type) => Number(parts.find((part) => part.type === type)?.value);
    const represented = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    guess += Date.UTC(year, month - 1, day, hour, minute) - represented;
  }
  return new Date(guess).toISOString();
}

function editedMadridTime(date, time) {
  const iso = madridLocalToIso(date, time);
  if (madridDate(new Date(iso)) !== date || madridTimeValue(iso) !== time) throw new Error('INVALID_LOCAL_TIME');
  return iso;
}

function languageButton() {
  return `<button class="language-btn" id="languageToggle" type="button">${state.lang === 'zh' ? 'ES' : '中文'}</button>`;
}

function renderConfigurationError() {
  app.innerHTML = `<main class="setup-page"><section class="setup-card">
    <span class="brand-mark">H</span><p class="eyebrow">CONFIGURATION REQUIRED</p>
    <h1>${L('等待连接新项目', 'Falta conectar el nuevo proyecto')}</h1>
    <p>${L('请先在 config.js 中填写新的 Supabase Project URL 和 sb_publishable 公钥。不要填写任何管理员密钥。', 'Añade en config.js la URL del nuevo proyecto y su clave sb_publishable. Nunca añadas una clave de administrador.')}</p>
    <div class="callout warning"><b>${L('安全', 'Seguridad')}</b><span>${L('service_role、sb_secret 和数据库密码只能保存在服务器端。', 'service_role, sb_secret y la contraseña de base de datos son solo para el servidor.')}</span></div>
  </section></main>`;
}

function renderAuth() {
  const kioskReady = Boolean(state.kiosk?.deviceId && state.kiosk?.deviceSecret);
  app.innerHTML = `<main class="auth-shell">
    <section class="auth-story">
      <div class="brand-lockup"><span class="brand-mark">H</span><span><b>HOLA!SEVILLA</b><small>CONTROL HORARIO OFICIAL</small></span></div>
      <div><p class="eyebrow">NOVAKEEPS S.L.</p><h1>${L('每一次到岗，清楚记录。', 'Cada jornada, claramente registrada.')}</h1><p>${L('四店统一排班、考勤、申请与审计。员工可在当天排班店铺设置的范围内用手机定位打卡；跨店等特殊情况由VIVI临时授权。', 'Horarios, fichajes, solicitudes y auditoría para las cuatro tiendas. El fichaje móvil usa el radio definido para la tienda asignada; las excepciones requieren autorización de VIVI.')}</p></div>
      <div class="auth-facts"><div><b>4</b><span>${L('家店铺', 'tiendas')}</span></div><div><b>20'</b><span>${L('休息', 'descanso')}</span></div><div><b>7h</b><span>${L('每日班次', 'jornada')}</span></div></div>
    </section>
    <section class="auth-panel">
      <div class="top-actions" style="justify-content:flex-end;margin-bottom:24px">${languageButton()}</div>
      <p class="eyebrow">ACCESS / ACCESO</p><h2>${L('选择使用方式', 'Elige cómo acceder')}</h2>
      <p>${L('员工手机、店铺固定电脑和VIVI管理后台使用不同权限。', 'El móvil del empleado, el ordenador de tienda y el panel de VIVI tienen permisos distintos.')}</p>
      <div class="entry-tabs">
        <button type="button" data-entry="employee" class="${state.entry === 'employee' ? 'active' : ''}">${L('员工手机', 'Empleado')}</button>
        <button type="button" data-entry="kiosk" class="${state.entry === 'kiosk' ? 'active' : ''}">${L('店铺电脑', 'Ordenador')}</button>
        <button type="button" data-entry="manager" class="${state.entry === 'manager' ? 'active' : ''}">VIVI</button>
      </div>
      <div id="entryContent">
        ${state.entry === 'kiosk' ? renderKioskEntry(kioskReady) : renderLoginForm(state.entry)}
      </div>
      <p class="form-status" id="authStatus"></p>
    </section>
  </main>`;
  bindAuth();
}

function renderLoginForm(role) {
  return `<form id="loginForm" class="stack-form" data-role="${role}">
    <label>${L('手机号', 'Teléfono')}<input id="loginPhone" type="tel" placeholder="+34 600 000 000" required autocomplete="username"></label>
    <label>${L('登录密码', 'Contraseña')}<input id="loginPassword" type="password" minlength="8" required autocomplete="current-password"></label>
    <button class="primary-btn" type="submit">${role === 'manager' ? L('进入四店管理后台', 'Entrar al panel de VIVI') : L('登录查看我的信息', 'Entrar a mi cuenta')}</button>
    <div class="callout"><b>${L('说明', 'Nota')}</b><span>${role === 'manager' ? L('只有VIVI管理员账号可以进入。', 'Solo puede acceder la cuenta administradora de VIVI.') : L('手机可查看排班和申请，也可在当天排班店铺设置的范围内定位打卡。', 'Puedes consultar turnos y solicitudes y fichar con ubicación dentro del radio de la tienda asignada.')}</span></div>
  </form>`;
}

function renderKioskEntry(ready) {
  if (ready) {
    return `<div class="stack-form"><div class="callout"><b>${L('已配置', 'Configurado')}</b><span>${escapeHTML(state.kiosk.storeName || L('店铺电脑', 'Ordenador de tienda'))}</span></div>
      <button class="primary-btn" id="openKiosk" type="button">${L('打开固定打卡界面', 'Abrir pantalla de fichaje')}</button>
      <button class="ghost-btn" id="clearKiosk" type="button">${L('解除此电脑配置', 'Quitar configuración')}</button></div>`;
  }
  return `<form id="kioskManagerLogin" class="stack-form">
    <p class="muted">${L('第一次需要VIVI在这台店铺电脑上登录并绑定店铺。绑定后员工只需选择姓名并输入6位PIN。', 'La primera vez VIVI debe iniciar sesión y vincular este ordenador a una tienda. Después el empleado solo elige su nombre e introduce su PIN de 6 cifras.')}</p>
    <label>${L('VIVI手机号', 'Teléfono de VIVI')}<input id="kioskManagerPhone" type="tel" required></label>
    <label>${L('VIVI登录密码', 'Contraseña de VIVI')}<input id="kioskManagerPassword" type="password" minlength="8" required></label>
    <button class="primary-btn" type="submit">${L('验证并配置此电脑', 'Verificar y configurar')}</button>
  </form>`;
}

function bindAuth() {
  $('#languageToggle')?.addEventListener('click', () => setLang(state.lang === 'zh' ? 'es' : 'zh'));
  $$('[data-entry]').forEach((button) => button.addEventListener('click', () => {
    state.entry = button.dataset.entry;
    renderAuth();
  }));
  $('#loginForm')?.addEventListener('submit', login);
  $('#openKiosk')?.addEventListener('click', () => openKiosk());
  $('#clearKiosk')?.addEventListener('click', () => {
    if (!confirm(L('确定解除这台电脑的店铺绑定？', '¿Quitar la vinculación de este ordenador?'))) return;
    localStorage.removeItem(KIOSK_STORAGE); state.kiosk = null; renderAuth();
  });
  $('#kioskManagerLogin')?.addEventListener('submit', startKioskConfiguration);
}

async function login(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  const desiredRole = form.dataset.role;
  const status = $('#authStatus');
  status.textContent = L('正在登录…', 'Iniciando sesión…');
  try {
    const { data, error } = await withTimeout(client.auth.signInWithPassword({
      email: loginEmailFromPhone($('#loginPhone').value),
      password: $('#loginPassword').value,
    }));
    if (error) throw error;
    const profile = await loadProfile(data.user.id);
    if (!profile || !profile.active || (desiredRole === 'manager' && profile.role !== 'manager') || (desiredRole === 'employee' && profile.role !== 'employee')) {
      await client.auth.signOut();
      status.textContent = desiredRole === 'manager' ? L('此账号不是VIVI管理员', 'Esta cuenta no es administradora') : L('此账号不是员工账号', 'Esta cuenta no es de empleado');
      return;
    }
    state.session = data.session; state.profile = profile; state.view = 'home';
    await withTimeout(loadPortalData()); renderPortal();
  } catch (error) {
    if (state.profile) {
      state.session = null; state.profile = null; state.data = {};
      await client.auth.signOut().catch(() => {});
    }
    status.textContent = errorText(error);
  } finally {
    button.disabled = false;
  }
}

async function loadProfile(userId) {
  const { data, error } = await withTimeout(client.from('profiles').select('*, stores(id,name,address)').eq('user_id', userId).single());
  if (error) {
    console.error('Profile load failed:', error);
    throw new Error('DATA_LOAD_FAILED');
  }
  return data;
}

async function startKioskConfiguration(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  const status = $('#authStatus');
  status.textContent = L('正在验证VIVI身份…', 'Verificando a VIVI…');
  try {
    const { data, error } = await withTimeout(client.auth.signInWithPassword({
      email: loginEmailFromPhone($('#kioskManagerPhone').value),
      password: $('#kioskManagerPassword').value,
    }));
    if (error) throw error;
    const profile = await loadProfile(data.user.id);
    if (profile?.role !== 'manager' || !profile.active) {
      await client.auth.signOut(); status.textContent = L('只有VIVI可以配置店铺电脑', 'Solo VIVI puede configurar el ordenador'); return;
    }
    const { data: stores, error: storeError } = await client.from('stores').select('*').eq('active', true).order('name');
    if (storeError) throw new Error('DATA_LOAD_FAILED');
    if (!stores?.length) throw new Error('STORE_NOT_FOUND');
    $('#entryContent').innerHTML = `<form id="finishKioskSetup" class="stack-form">
      <label>${L('绑定店铺', 'Tienda vinculada')}<select id="kioskStore">${stores.map((store) => `<option value="${store.id}">${escapeHTML(store.name)}</option>`).join('')}</select></label>
      <label>${L('电脑名称', 'Nombre del ordenador')}<input id="kioskName" value="${L('店铺收银电脑', 'Ordenador de caja')}" required minlength="2"></label>
      <button class="primary-btn" type="submit">${L('完成绑定', 'Completar vinculación')}</button>
    </form>`;
    $('#finishKioskSetup').addEventListener('submit', finishKioskConfiguration);
    status.textContent = '';
  } catch (error) {
    await client.auth.signOut().catch(() => {});
    state.session = null;
    state.profile = null;
    status.textContent = errorText(error);
  } finally {
    button.disabled = false;
  }
}

async function finishKioskConfiguration(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  const status = $('#authStatus');
  status.textContent = L('正在生成此电脑的独立凭证…', 'Creando credencial del ordenador…');
  try {
    const storeId = $('#kioskStore').value;
    const result = await adminAction({ action: 'create_kiosk', storeId, name: $('#kioskName').value });
    const { data: store } = await client.from('stores').select('name').eq('id', storeId).maybeSingle();
    state.kiosk = { deviceId: result.deviceId, deviceSecret: result.deviceSecret, storeName: store?.name || '' };
    localStorage.setItem(KIOSK_STORAGE, JSON.stringify(state.kiosk));
    await client.auth.signOut(); state.session = null; state.profile = null;
    await openKiosk();
  } catch (error) {
    status.textContent = errorText(error);
  } finally {
    button.disabled = false;
  }
}

async function functionRequest(name, body, { authenticated = false, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const started = Date.now();
  let stage = 'session';
  const headers = { 'Content-Type': 'application/json', apikey: config.supabasePublishableKey };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let abortHandler;
  const aborted = new Promise((_, reject) => {
    abortHandler = () => reject(new Error('REQUEST_TIMEOUT'));
    controller.signal.addEventListener('abort', abortHandler, {once:true});
  });
  try {
    if (authenticated) {
      const { data, error } = await Promise.race([client.auth.getSession(),aborted]);
      if (error || !data?.session?.access_token) throw new Error('SESSION_EXPIRED');
      headers.Authorization = `Bearer ${data.session.access_token}`;
    }
    stage = 'request';
    const response = await Promise.race([fetch(`${config.supabaseUrl}/functions/v1/${name}`, {
      method:'POST',headers,body:JSON.stringify(body),signal:controller.signal,cache:'no-store',
    }),aborted]);
    stage = 'response';
    const responseText = await Promise.race([response.text(),aborted]);
    let result;
    try { result = JSON.parse(responseText); }
    catch { throw new Error('INVALID_SERVER_RESPONSE'); }
    if (!response.ok || result?.error) {
      const error = new Error(result?.error || `HTTP_${response.status}`);
      Object.assign(error,{status:response.status,code:result?.code,detail:result?.detail,recordCounts:result?.recordCounts,maximumM:result?.maximumM});throw error;
    }
    return result;
  } catch(original) {
    const error = controller.signal.aborted || original?.name === 'AbortError' ? new Error('REQUEST_TIMEOUT')
      : original instanceof TypeError ? new Error('NETWORK_ERROR') : original;
    error.diagnostic = {service:name,action:body.action || 'punch',stage,elapsedMs:Date.now()-started,status:error.status || null,code:normalizedErrorCode(error)};
    throw error;
  } finally { clearTimeout(timeout);controller.signal.removeEventListener('abort',abortHandler); }
}

async function rawFunction(name, body) {
  return functionRequest(name, body);
}

async function openKiosk() {
  clearTimeout(kioskResetTimer);
  if (!state.kiosk) { state.entry = 'kiosk'; renderAuth(); return; }
  state.kioskSuccess = null; state.kioskSelected = null;
  app.innerHTML = `<div class="boot"><span class="brand-mark">H</span><p>${L('正在加载今日员工…', 'Cargando empleados de hoy…')}</p></div>`;
  try {
    const result = await rawFunction('kiosk-punch', { action: 'list', ...state.kiosk });
    state.kioskEmployees = result.employees || []; state.kioskStore = result.store;
    renderKiosk();
  } catch (error) {
    forgetKioskIfInvalid(error);
    toast(errorText(error), true); renderAuth();
  }
}

function eventLabel(type) {
  return ({ clock_in: L('上班', 'Entrada'), break_start: L('开始休息', 'Inicio pausa'), break_end: L('结束休息', 'Fin pausa'), clock_out: L('下班', 'Salida') })[type] || type;
}

function nextActionsFromRecord(record) {
  if (record?.clock_out || record?.correction_kind === 'absence') return [];
  if (!record?.clock_in && (record?.break_start || record?.break_end)) return [];
  if (!record?.clock_in) return ['clock_in'];
  if (record.break_start && !record.break_end) return ['break_end'];
  if (!record.break_start && !record.break_end) return ['break_start', 'clock_out'];
  return ['clock_out'];
}

function renderKiosk() {
  const selected = state.kioskEmployees.find((item) => item.user_id === state.kioskSelected);
  app.innerHTML = `<main class="kiosk-shell">
    <header class="kiosk-top"><div class="brand-lockup"><span class="brand-mark">H</span><span><b>HOLA!SEVILLA</b><small>${escapeHTML(state.kioskStore?.name || state.kiosk?.storeName || '')}</small></span></div><div class="kiosk-clock"><b id="kioskTime">${timeText(new Date())}</b><small>${madridDisplay()}</small></div></header>
    <section class="kiosk-card">
      ${state.kioskSuccess ? `<div class="success-panel"><b>✓ ${escapeHTML(state.kioskSuccess.name)}</b><span>${escapeHTML(eventLabel(state.kioskSuccess.eventType))} · ${escapeHTML(timeText(state.kioskSuccess.occurredAt))}</span><p>${state.kioskSuccess.photoCaptured ? L('打卡已记录，现场照片已安全上传且不会保存在电脑中。', 'Fichaje registrado. La foto se subió de forma segura y no se guardó en el ordenador.') : L('打卡已记录，系统将自动退出。', 'Fichaje registrado. La pantalla se cerrará automáticamente.')}</p></div>` : `
        <p class="eyebrow">FICHAJE EN TIENDA</p><h1>${L('选择你的姓名', 'Elige tu nombre')}</h1><p>${L('确认姓名后输入个人6位PIN。上班和下班会自动拍摄现场照片；照片不会保存在这台电脑中。', 'Después introduce tu PIN personal de 6 cifras. En la entrada y la salida se hará una foto automática que no se guardará en este ordenador.')}</p>
        <input id="employeeSearch" type="search" placeholder="${L('搜索姓名…', 'Buscar nombre…')}" autocomplete="off">
        <div class="employee-picker" id="employeePicker">${renderEmployeeChoices(state.kioskEmployees, selected)}</div>
        ${selected ? `<div class="pin-box"><label>${L('个人6位PIN', 'PIN personal de 6 cifras')}<input id="kioskPin" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" autofocus></label></div>
          <div class="punch-actions">${selected.nextActions.map((action) => `<button class="${action === 'clock_out' ? 'secondary-btn' : 'primary-btn'}" type="button" data-punch="${action}">${eventLabel(action)}</button>`).join('') || `<p>${L('今天已经完成打卡', 'La jornada de hoy ya está completa')}</p>`}</div>` : ''}
      `}
    </section>
    <footer class="kiosk-footer"><button class="link-btn" id="kioskRefresh" type="button">↻ ${L('刷新', 'Actualizar')}</button><button class="link-btn" id="exitKiosk" type="button">${L('返回登录', 'Volver al acceso')}</button></footer>
  </main>`;
  bindKiosk();
}

function renderEmployeeChoices(employees, selected) {
  if (!employees.length) return `<div class="empty">${L('今天没有排在此店的员工，请检查已发布排班', 'No hay empleados asignados hoy a esta tienda. Revisa el horario publicado')}</div>`;
  return employees.map((employee) => `<button class="employee-choice ${selected?.user_id === employee.user_id ? 'active' : ''}" type="button" data-employee="${employee.user_id}"><b>${escapeHTML(employee.full_name)}</b><small>${escapeHTML(employee.employee_no)} · ${employee.events.length ? eventLabel(employee.events.at(-1).event_type) + ' ' + timeText(employee.events.at(-1).occurred_at) : L('尚未打卡', 'Sin fichar')}</small></button>`).join('');
}

function bindKiosk() {
  $('#exitKiosk')?.addEventListener('click', () => { clearTimeout(kioskResetTimer); renderAuth(); });
  $('#kioskRefresh')?.addEventListener('click', openKiosk);
  $('#employeeSearch')?.addEventListener('input', (event) => {
    const term = event.target.value.trim().toLowerCase();
    const list = state.kioskEmployees.filter((employee) => `${employee.full_name} ${employee.employee_no}`.toLowerCase().includes(term));
    $('#employeePicker').innerHTML = renderEmployeeChoices(list, state.kioskEmployees.find((item) => item.user_id === state.kioskSelected));
    bindEmployeeChoices();
  });
  bindEmployeeChoices();
  $$('[data-punch]').forEach((button) => button.addEventListener('click', () => kioskPunch(button.dataset.punch)));
}

function bindEmployeeChoices() {
  $$('[data-employee]').forEach((button) => button.addEventListener('click', () => {
    state.kioskSelected = button.dataset.employee; renderKiosk();
  }));
}

function kioskPhotoRequired(eventType) {
  return eventType === 'clock_in' || eventType === 'clock_out';
}

function waitMs(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function captureKioskPhoto(eventType) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('CAMERA_UNAVAILABLE');
  const modalRoot = $('#modalRoot');
  let stream = null;
  let video = null;
  try {
    modalRoot.innerHTML = `<section class="modal camera-modal" role="dialog" aria-modal="true" aria-labelledby="cameraTitle">
      <div class="modal-head"><div><p class="eyebrow">LIVE PHOTO</p><h2 id="cameraTitle">${eventLabel(eventType)} · ${L('现场拍照', 'Foto en directo')}</h2></div><button class="close-btn" id="cameraCancel" type="button" aria-label="${L('取消', 'Cancelar')}">×</button></div>
      <p>${L('请本人正对摄像头。画面将在2秒后自动拍摄，照片不会保存在电脑里。', 'Mira de frente a la cámara. La foto se hará automáticamente en 2 segundos y no se guardará en el ordenador.')}</p>
      <div class="camera-frame"><video id="kioskCamera" autoplay muted playsinline></video><strong id="cameraCountdown">…</strong></div>
      <p class="camera-status" id="cameraStatus">${L('正在启动摄像头…', 'Iniciando la cámara…')}</p>
    </section>`;
    $('#cameraCancel')?.addEventListener('click', () => { modalRoot.innerHTML = ''; });

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
    } catch (error) {
      if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') throw new Error('CAMERA_PERMISSION_DENIED');
      throw new Error('CAMERA_UNAVAILABLE');
    }
    video = $('#kioskCamera');
    if (!video) throw new Error('CAMERA_CANCELLED');
    video.srcObject = stream;
    if (video.readyState < 2) {
      await Promise.race([
        new Promise((resolve, reject) => {
          video.addEventListener('loadeddata', resolve, { once: true });
          video.addEventListener('error', () => reject(new Error('CAMERA_UNAVAILABLE')), { once: true });
        }),
        waitMs(10_000).then(() => { throw new Error('CAMERA_UNAVAILABLE'); }),
      ]);
    }
    await video.play();
    for (const number of [2, 1]) {
      if (!video.isConnected) throw new Error('CAMERA_CANCELLED');
      $('#cameraCountdown').textContent = String(number);
      $('#cameraStatus').textContent = L('请保持正对摄像头', 'Mantén la mirada hacia la cámara');
      await waitMs(1000);
    }
    if (!video.isConnected || !video.videoWidth || !video.videoHeight) throw new Error('CAMERA_UNAVAILABLE');

    const scale = Math.min(1, 640 / video.videoWidth, 480 / video.videoHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('CAMERA_UNAVAILABLE');
    context.translate(canvas.width, 0);
    context.scale(-1, 1);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const photoDataUrl = canvas.toDataURL('image/jpeg', 0.72);
    canvas.width = 1;
    canvas.height = 1;
    if (!photoDataUrl.startsWith('data:image/jpeg;base64,') || photoDataUrl.length > 600_100) throw new Error('PHOTO_TOO_LARGE');
    $('#cameraCountdown').textContent = '✓';
    $('#cameraStatus').textContent = L('照片已拍摄，正在安全上传…', 'Foto realizada. Subiendo de forma segura…');
    return { photoDataUrl, photoCapturedAt: new Date().toISOString() };
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    if (video) video.srcObject = null;
    if (modalRoot) modalRoot.innerHTML = '';
  }
}

async function kioskPunch(eventType) {
  const pin = $('#kioskPin')?.value || '';
  if (!/^\d{6}$/.test(pin)) { toast(L('请输入6位PIN', 'Introduce el PIN de 6 cifras'), true); return; }
  if (state.busy) return;
  state.busy = true;
  $$('[data-punch]').forEach((button) => { button.disabled = true; });
  try {
    const photo = kioskPhotoRequired(eventType) ? await captureKioskPhoto(eventType) : null;
    const result = await rawFunction('kiosk-punch', {
      action: 'punch', ...state.kiosk, employeeId: state.kioskSelected, pin, eventType,
      ...(photo || {}),
    });
    state.kioskSuccess = { name: result.employee.name, eventType, occurredAt: result.event.occurredAt, photoCaptured: result.photoCaptured };
    renderKiosk();
    kioskResetTimer = setTimeout(() => openKiosk(), 5000);
  } catch (error) {
    if (forgetKioskIfInvalid(error)) { toast(errorText(error), true); renderAuth(); return; }
    toast(errorText(error), true);
    const pinInput = $('#kioskPin');
    if (pinInput) { pinInput.value = ''; pinInput.focus(); }
  }
  finally {
    state.busy = false;
    $$('[data-punch]').forEach((button) => { button.disabled = false; });
  }
}

async function loadPortalData() {
  if (!state.profile) return;
  if (state.profile.role === 'manager') await loadManagerData(); else await loadEmployeeData();
}

function assertQueryResults(results) {
  const failed = results.find((result) => result?.error);
  if (!failed) return;
  console.error('Supabase data query failed:', failed.error);
  throw new Error('DATA_LOAD_FAILED');
}

function mergeDailyRows(...groups) {
  const rows = new Map();
  for (const items of groups) {
    for (const item of items || []) rows.set(item.employee_id + ':' + item.work_date, item);
  }
  return [...rows.values()].sort((a, b) => a.work_date.localeCompare(b.work_date));
}

function mergeRequestRows(...groups) {
  const rows = new Map(groups.flatMap((items) => (items || []).map((item) => [item.id, item])));
  return [...rows.values()].sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending')
    || String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

async function checkSystemHealth() {
  const functionNames = ['admin-api', 'kiosk-punch', 'gps-punch'];
  const checks = await Promise.all(functionNames.map(async (name) => {
    try {
      const result = await functionRequest(name, { action: 'health' }, { timeoutMs: 8_000 });
      return { name, ok: result?.release === FUNCTION_RELEASES[name], release: result?.release || '' };
    } catch (error) {
      return { name, ok: false, error: errorText(error) };
    }
  }));
  state.health = checks;
}

async function loadEmployeeData() {
  const today = madridDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  const scheduleEnd = monthLastDate(today.slice(0, 7)) > addDays(today, 14) ? monthLastDate(today.slice(0, 7)) : addDays(today, 14);
  const recordsMonth = currentCalendarMonth('employeeAttendanceMonth');
  const personalScheduleMonth = currentCalendarMonth('employeeScheduleMonth');
  const otherMonth = recordsMonth !== today.slice(0, 7);
  const employeeId = state.profile.user_id;
  const recordsStart = `${recordsMonth}-01`;
  const recordsEnd = monthLastDate(recordsMonth);
  const scheduleQuery = (from, to) => client.from('schedules').select('*, stores(name,address,radius_m)').eq('employee_id', employeeId).eq('published', true).gte('work_date', from).lte('work_date', to).order('work_date');
  const attendanceQuery = (from, to) => client.from('attendance_daily').select('*').eq('employee_id', employeeId).gte('work_date', from).lte('work_date', to).order('work_date', { ascending: false });
  const now = new Date().toISOString();
  const dayStart = madridLocalToIso(today, '00:00');
  const dayEnd = madridLocalToIso(addDays(today, 1), '00:00');
  const [stores, schedules, attendance, requests, permissions, todayEvents, otherSchedules, otherAttendance, personalSchedules, openRequests] = await Promise.all([
    client.from('stores').select('*').eq('active', true).order('name'),
    scheduleQuery(monthStart, scheduleEnd),
    attendanceQuery(monthStart, today),
    client.from('requests').select('*').eq('employee_id', state.profile.user_id).order('created_at', { ascending: false }).limit(50),
    client.from('gps_permissions').select('*, stores(name,address,latitude,longitude,radius_m)').eq('employee_id', state.profile.user_id).eq('active', true).lte('valid_from', now).gte('valid_until', now).order('valid_until'),
    client.from('attendance_events').select('employee_id,store_id,event_type,occurred_at')
      .eq('employee_id', state.profile.user_id).gte('occurred_at', dayStart).lt('occurred_at', dayEnd)
      .order('occurred_at'),
    otherMonth ? scheduleQuery(recordsStart, recordsEnd) : null,
    otherMonth ? attendanceQuery(recordsStart, recordsEnd) : null,
    personalScheduleMonth !== today.slice(0, 7) && personalScheduleMonth !== recordsMonth
      ? scheduleQuery(personalScheduleMonth + '-01', monthLastDate(personalScheduleMonth)) : null,
    client.from('requests').select('*').eq('employee_id', employeeId).eq('status', 'pending').order('created_at', { ascending: false }),
  ]);
  assertQueryResults([stores, schedules, attendance, requests, permissions, otherSchedules, otherAttendance, personalSchedules, openRequests]);
  const attendanceRows = mergeDailyRows(otherAttendance?.data, attendance.data).filter((item) => item.employee_id === employeeId);
  const cachedEvents = readJSON(PUNCH_CACHE_STORAGE, []).filter((item) =>
    item?.employee_id === state.profile.user_id && item?.work_date === today
  );
  const serverEvents = !todayEvents.error ? (todayEvents.data || []) : [];
  const effectiveEvents = [...serverEvents, ...cachedEvents].sort((a, b) =>
    String(a.occurred_at).localeCompare(String(b.occurred_at))
  );
  if (effectiveEvents.length) {
    const existingIndex = attendanceRows.findIndex((item) => item.work_date === today);
    const existing = existingIndex >= 0 ? attendanceRows[existingIndex] : {
      employee_id: state.profile.user_id,
      store_id: effectiveEvents[0]?.store_id || null,
      work_date: today,
    };
    const merged = { ...existing };
    for (const event of merged.correction_kind === 'absence' ? [] : effectiveEvents) {
      const field = ({ clock_in: 'clock_in', break_start: 'break_start', break_end: 'break_end', clock_out: 'clock_out' })[event.event_type];
      if (field && !merged[field]) merged[field] = event.occurred_at;
    }
    if (existingIndex >= 0) attendanceRows[existingIndex] = merged;
    else attendanceRows.unshift(merged);
  }
  if (todayEvents.error) console.warn('Attendance event fallback unavailable:', todayEvents.error);
  state.data = {
    stores: stores.data || [],
    schedules: mergeDailyRows(personalSchedules?.data, otherSchedules?.data, schedules.data).filter((item) => item.employee_id === employeeId),
    attendance: attendanceRows,
    requests: mergeRequestRows(openRequests.data, requests.data).filter((item) => item.employee_id === employeeId),
    permissions: (permissions.data || []).filter((item) => item.employee_id === state.profile.user_id),
  };
}
async function loadManagerData() {
  const today = madridDate();
  const attendanceMonth = currentCalendarMonth('attendanceMonth');
  const monthStart = `${attendanceMonth}-01`;
  const attendanceMonthEnd = monthLastDate(attendanceMonth);
  const attendanceEnd = attendanceMonth === today.slice(0,7) ? today : attendanceMonthEnd;
  const scheduleMonth = currentScheduleMonth();
  const scheduleStart = addDays(`${scheduleMonth}-01`, -7);
  const scheduleEnd = monthLastDate(scheduleMonth);
  const scheduleQuery = (from, to) => client.from('schedules').select('*, stores(name)').gte('work_date', from).lte('work_date', to).order('work_date');
  const leaveYear = scheduleMonth.slice(0, 4);
  const dayStart = madridLocalToIso(today, '00:00');
  const dayEnd = madridLocalToIso(addDays(today, 1), '00:00');
  const photoStart = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const [stores, employees, schedules, todaySchedules, events, todayAttendance, requests, permissions, devices, attendance, audits, photoEvents, annualLeave, reportSchedules, openRequests] = await Promise.all([
    client.from('stores').select('*').order('name'),
    client.from('profiles').select('*, stores(name)').eq('role', 'employee').order('full_name'),
    scheduleQuery(scheduleStart, scheduleEnd),
    client.from('schedules').select('*, stores(name)').eq('work_date', today).order('starts_at'),
    client.from('attendance_events').select('*, stores(name)').gte('occurred_at', dayStart).lt('occurred_at', dayEnd).order('occurred_at'),
    client.from('attendance_daily').select('*').eq('work_date', today).order('employee_id'),
    client.from('requests').select('*').order('created_at', { ascending: false }).limit(100),
    client.from('gps_permissions').select('*, stores(name)').eq('active', true).gte('valid_until', new Date().toISOString()).order('valid_until'),
    client.from('kiosk_devices').select('*, stores(name)').order('created_at', { ascending: false }),
    client.from('attendance_daily').select('*').gte('work_date', monthStart).lte('work_date', attendanceEnd).order('work_date', { ascending: false }),
    client.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(100),
    client.from('attendance_events').select('id, employee_id, store_id, event_type, source, occurred_at, metadata, stores(name)')
      .eq('source', 'kiosk').in('event_type', ['clock_in', 'clock_out']).gte('occurred_at', photoStart)
      .order('occurred_at', { ascending: false }).limit(1500),
    client.from('schedules').select('employee_id, work_date').eq('schedule_kind', 'annual_leave').eq('published', true)
      .gte('work_date', `${leaveYear}-01-01`).lte('work_date', `${leaveYear}-12-31`).order('work_date'),
    monthStart < scheduleStart || attendanceMonthEnd > scheduleEnd ? scheduleQuery(monthStart, attendanceMonthEnd) : null,
    client.from('requests').select('*').eq('status', 'pending').order('created_at', { ascending: false }),
  ]);
  const results = [stores, employees, schedules, todaySchedules, events, todayAttendance, requests, permissions, devices, attendance, audits, photoEvents, reportSchedules, openRequests];
  assertQueryResults(results);
  const employeeById = new Map((employees.data || []).map((employee) => [employee.user_id, employee]));
  const attachEmployee = (items) => (items || []).map((item) => ({ ...item, profiles: employeeById.get(item.employee_id) || null }));
  state.data = {
    stores: stores.data || [],
    employees: employees.data || [],
    schedules: attachEmployee(mergeDailyRows(reportSchedules?.data, schedules.data)),
    todaySchedules: attachEmployee(todaySchedules.data),
    events: attachEmployee(events.data),
    todayAttendance: attachEmployee(todayAttendance.data),
    requests: attachEmployee(mergeRequestRows(openRequests.data, requests.data)),
    permissions: attachEmployee(permissions.data),
    devices: devices.data || [],
    attendance: attendance.data || [],
    audits: audits.data || [],
    photoEvents: attachEmployee(photoEvents.data),
    annualLeave: annualLeave.data || [],
    annualLeaveReady: !annualLeave.error,
  };
  if (!state.health) await checkSystemHealth();
}

function navItems() {
  return state.profile.role === 'manager'
    ? [['home', L('四店总览', 'Resumen')], ['employees', L('员工账号', 'Empleados')], ['schedule', L('排班', 'Horarios')], ['requests', L('申请审批', 'Solicitudes')], ['gps', L('GPS授权', 'Permisos GPS')], ['stores', L('店铺设置', 'Tiendas')], ['export', L('考勤与报表', 'Jornada e informes')]]
    : [['home', L('我的首页', 'Mi inicio')], ['my-schedule', L('我的排班', 'Mi horario')], ['records', L('考勤记录', 'Mis fichajes')], ['requests', L('提交申请', 'Solicitudes')], ['profile', L('个人资料', 'Mi perfil')]];
}

function renderNavigation(items) {
  const button = ([view,label]) => `<button class="nav-btn ${state.view === view ? 'active' : ''}" data-view="${view}">${label}</button>`;
  if (state.profile.role !== 'manager') return items.map(button).join('');
  const daily = ['home','schedule','export','requests','employees'].map(view=>items.find(item=>item[0]===view)).filter(Boolean);
  const extra = items.filter(item=>!daily.includes(item));
  return daily.map(button).join('') + `<details class="nav-extra" ${extra.some(item=>item[0]===state.view) ? 'open' : ''}><summary>${L('更多设置','Más ajustes')}</summary>${extra.map(button).join('')}</details>`;
}

function renderPortal() {
  const items = navItems();
  if (!items.some(([view]) => view === state.view)) state.view = 'home';
  const currentTitle = items.find(([view]) => view === state.view)?.[1] || '';
  app.innerHTML = `<div class="app-layout">
    <aside class="sidebar"><div class="brand-lockup"><span class="brand-mark">H</span><span><b>HOLA!SEVILLA</b><small>CONTROL HORARIO</small></span></div>
      <nav>${renderNavigation(items)}</nav>
      <div class="sidebar-bottom"><div class="account-chip"><b>${escapeHTML(state.profile.full_name)}</b><small>${state.profile.role === 'manager' ? 'VIVI · MANAGER' : `${escapeHTML(state.profile.employee_no)} · ${escapeHTML(state.profile.stores?.name || '')}`}</small></div><button class="ghost-btn" id="logout" type="button">${L('退出登录', 'Cerrar sesión')}</button></div>
    </aside>
    <main class="main-area"><header class="topbar"><div><p class="eyebrow">${state.profile.role === 'manager' ? 'VIVI · 4 STORES' : escapeHTML(state.profile.stores?.name || 'HOLA!SEVILLA')}</p><h1>${currentTitle}</h1></div><div class="top-actions">${languageButton()}<button class="ghost-btn" id="refreshData" type="button">↻</button><div class="date-chip"><b id="portalClock">${timeText(new Date())}</b><small>${madridDisplay()}</small></div></div></header>
      <section class="view">${renderPortalView()}</section></main>
    <nav class="mobile-nav">${items.map(([view, label]) => `<button class="${state.view === view ? 'active' : ''}" data-view="${view}" type="button">${label}</button>`).join('')}</nav>
  </div>`;
  bindPortal();
}

function renderPortalView() {
  if (state.profile.role === 'manager') {
    return ({ home: renderManagerHome, employees: renderEmployees, schedule: renderSchedule, requests: renderManagerRequests, gps: renderGpsAdmin, stores: renderStores, export: renderExport })[state.view]?.() || '';
  }
  return ({ home: renderEmployeeHome, 'my-schedule': renderMySchedule, records: renderRecords, requests: renderEmployeeRequests, profile: renderProfile })[state.view]?.() || '';
}

function storeGpsRadius(store, maxDistanceM) {
  const radiusM = Number(store?.radius_m);
  if (!Number.isInteger(radiusM) || radiusM < MIN_STORE_GPS_RADIUS_M || radiusM > MAX_STORE_GPS_RADIUS_M) return null;
  const limitM = Number(maxDistanceM);
  return Number.isInteger(limitM) && limitM > 0 ? Math.min(radiusM, limitM) : radiusM;
}

function gpsRadiusFromDiameter(diameterM) {
  const radiusM = diameterM / 2;
  if (!Number.isInteger(radiusM) || radiusM < MIN_STORE_GPS_RADIUS_M || radiusM > MAX_STORE_GPS_RADIUS_M) throw new Error('INVALID_RADIUS');
  return radiusM;
}

function gpsRadiusText(radiusM) {
  return radiusM === null ? L('按店铺设置的范围', 'Según el radio de la tienda') : L(`距店铺中心 ${radiusM} 米内`, `Dentro de ${radiusM} m del centro de la tienda`);
}

function renderEmployeeHome() {
  const today = madridDate();
  const schedule = state.data.schedules.find((item) => item.employee_id === state.profile.user_id && item.work_date === today);
  const record = state.data.attendance.find((item) => item.employee_id === state.profile.user_id && item.work_date === today);
  const permissions = state.data.permissions || [];
  const kind = scheduleKind(schedule);
  const radiusM = schedule && !schedule.is_day_off ? storeGpsRadius(schedule.stores) : null;
  const status = schedule?.is_day_off ? requestTypeLabel(kind) : record?.clock_out ? L('今日已完成', 'Jornada completada') : record?.clock_in ? L('工作进行中', 'Jornada en curso') : L('等待到店', 'Pendiente de entrada');
  return `<div class="page-grid">
    <article class="card hero-card"><div><p class="eyebrow">${dateText(today)}</p><h2>${escapeHTML(state.profile.full_name)}，${status}</h2><p>${schedule ? (schedule.is_day_off ? L('排班：', 'Horario: ') + requestTypeLabel(kind) : `${escapeHTML(schedule.stores?.name || '')} · ${timeText(schedule.starts_at)}—${timeText(schedule.ends_at)}`) : L('VIVI尚未发布今天的排班', 'VIVI todavía no ha publicado el horario de hoy')}</p></div><div class="hero-meta"><span>${L('手机定位', 'Móvil')} · ${gpsRadiusText(radiusM)}</span><span>${L('店铺电脑：PIN打卡', 'Ordenador: fichaje con PIN')}</span></div></article>
    <article class="card summary-card"><div class="metric"><span>${L('上班', 'Entrada')}</span><b>${timeText(record?.clock_in)}</b></div><div class="metric"><span>${L('休息', 'Pausa')}</span><b>${timeText(record?.break_start)}–${timeText(record?.break_end)}</b></div><div class="metric"><span>${L('下班', 'Salida')}</span><b>${timeText(record?.clock_out)}</b></div></article>
  </div>
  ${renderScheduledMobilePunch(schedule, record)}
  ${['sick_leave', 'absence'].includes(kind) ? '' : permissions.map((permission) => renderGpsCard(permission, record)).join('')}
  <article class="card"><div class="section-head"><div><h2>${L('近期排班', 'Próximos turnos')}</h2></div><button class="ghost-btn" type="button" data-view="my-schedule">${L('查看整月／申请', 'Ver el mes y solicitar')}</button></div>${scheduleTable(state.data.schedules.filter((item) => item.work_date >= today).slice(0, 7), false)}</article>`;
}

function renderScheduledMobilePunch(schedule, record) {
  const nextActions = nextActionsFromRecord(record);
  const radiusM = schedule && !schedule.is_day_off ? storeGpsRadius(schedule.stores) : null;
  let content;
  if (!schedule) {
    content = `<div class="callout warning"><b>${L('不能打卡', 'No disponible')}</b><span>${L('今天没有已发布的排班，请联系VIVI。', 'No hay horario publicado para hoy. Contacta con VIVI.')}</span></div>`;
  } else if (schedule.is_day_off) {
    content = `<div class="callout"><b>${requestTypeLabel(scheduleKind(schedule))}</b><span>${L('当天未安排工作，无需正常打卡。', 'No hay jornada asignada; no tienes que fichar de forma ordinaria.')}</span></div>`;
  } else if (!nextActions.length) {
    content = record?.clock_out || record?.correction_kind === 'absence'
      ? `<span class="status ok">${record?.clock_out ? L('今天已经完成打卡', 'La jornada de hoy ya está completa') : L('已登记缺勤', 'Ausencia registrada')}</span>`
      : `<button class="ghost-btn" type="button" data-request-missed-punch="${madridDate()}">${L('缺少上班打卡，申请补卡', 'Falta la entrada; solicitar fichaje')}</button>`;
  } else {
    content = `<div class="button-row">${nextActions.map((event) => `<button class="${event === 'clock_out' ? 'secondary-btn' : 'primary-btn'}" data-gps-punch="${event}" type="button">${eventLabel(event)}</button>`).join('')}</div>`;
  }
  return `<article class="card"><p class="eyebrow">MOBILE GPS PUNCH</p><h2>${L('手机定位打卡', 'Fichaje móvil con GPS')}</h2><p>${schedule && !schedule.is_day_off ? `${escapeHTML(schedule.stores?.name || '')}<br>${escapeHTML(schedule.stores?.address || '')}` : L('手机打卡必须对应当天已发布的排班。', 'El fichaje móvil debe corresponder al horario publicado de hoy.')}</p>${content}<div class="callout"><b>GPS</b><span>${gpsRadiusText(radiusM)} · ${L('点击打卡时只读取一次位置。必须允许精确定位；系统不会持续追踪。', 'La ubicación se obtiene una sola vez al fichar. Debes permitir ubicación precisa; no hay seguimiento continuo.')}</span></div></article>`;
}

function renderGpsCard(permission, record) {
  const used = permission.used_events || [];
  const nextActions = nextActionsFromRecord(record);
  const allowed = (permission.allowed_events || []).filter((event) => !used.includes(event) && nextActions.includes(event));
  const radiusM = storeGpsRadius(permission.stores, permission.max_distance_m);
  return `<article class="card"><p class="eyebrow">TEMPORARY GPS AUTHORIZATION</p><h2>${L('特殊情况手机GPS打卡已授权', 'Fichaje GPS autorizado temporalmente')}</h2><p>${escapeHTML(permission.stores?.name || '')}<br>${madridDisplay(new Date(permission.valid_from), true)} → ${madridDisplay(new Date(permission.valid_until), true)}<br>${escapeHTML(permission.reason)}</p><div class="button-row">${allowed.map((event) => `<button class="primary-btn" data-gps-punch="${event}" data-gps-permission="${permission.id}" type="button">${eventLabel(event)}</button>`).join('') || `<span class="status ok">${nextActions.length ? L('当前没有符合顺序的可用动作', 'No hay una acción disponible en este momento') : L('今天已经完成打卡', 'La jornada de hoy ya está completa')}</span>`}</div><div class="callout"><b>GPS</b><span>${L('临时跨店打卡使用授权店铺的范围。', 'El fichaje excepcional utiliza el radio de la tienda autorizada.')} ${gpsRadiusText(radiusM)}</span></div></article>`;
}

function scheduleKind(item) {
  if (item?.schedule_kind === 'annual_leave') return 'annual_leave';
  if (['sick_leave', 'sick', 'medical_leave'].includes(item?.schedule_kind)) return 'sick_leave';
  if (item?.schedule_kind === 'absence') return 'absence';
  return item?.is_day_off ? 'day_off' : 'work';
}

const SICK_LEAVE_MARKER = '[SICK_LEAVE]';

function isSickLeaveRecord(item) {
  if (item?.correction_kind !== 'absence') return false;
  const reason = String(item.correction_reason || '');
  return reason.includes(SICK_LEAVE_MARKER) || /(^|[\s:：])(病假|baja médica)([\s:：]|$)/i.test(reason);
}

function visibleCorrectionReason(item) {
  return String(item?.correction_reason || '').replace(SICK_LEAVE_MARKER, '').trim();
}

function correctionDefaultReason(kind) {
  return ({
    attendance: '忘记打卡 / Olvidó fichar',
    absence: '缺勤 / Ausencia',
    sick_leave: '病假 / Baja médica',
    annual_leave: '年假 / Vacaciones',
    day_off: '休息 / Descanso',
  })[kind] || '';
}

function scheduleTable(items, showEmployee = true, editable = false) {
  if (!items.length) return `<div class="empty">${L('暂无排班', 'No hay horarios')}</div>`;
  return `<div class="table-wrap"><table><thead><tr>${showEmployee ? `<th>${L('员工', 'Empleado')}</th>` : ''}<th>${L('日期', 'Fecha')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('时间', 'Horario')}</th>${editable ? `<th>${L('操作', 'Acción')}</th>` : ''}</tr></thead><tbody>${items.map((item) => {
    const kind = scheduleKind(item);
    return `<tr>${showEmployee ? `<td><b>${escapeHTML(item.profiles?.full_name || '')}</b><br><small>${escapeHTML(item.profiles?.employee_no || '')}</small></td>` : ''}<td>${dateText(item.work_date)}</td><td>${kind === 'work' ? escapeHTML(item.stores?.name || '') : '—'}</td><td>${kind === 'work' ? scheduleDayLabel(item) : `<span class="status ${scheduleStatusClass(kind)}">${requestTypeLabel(kind)}</span>`}</td>${editable ? `<td>${item.profiles?.active === false ? '—' : `<button class="ghost-btn" data-edit-schedule="${item.id}" type="button">${L('修改', 'Modificar')}</button>`}</td>` : ''}</tr>`;
  }).join('')}</tbody></table></div>`;
}

function scheduleDayLabel(item) {
  if (!item) return L('未排班', 'Sin turno');
  const kind = scheduleKind(item);
  return kind === 'work' ? `${timeText(item.starts_at)}–${timeText(item.ends_at)}` : requestTypeLabel(kind);
}

function scheduleStatusClass(kind) {
  return ({ annual_leave: 'annual-leave', sick_leave: 'pending', absence: 'alert' })[kind] || '';
}

function renderMySchedule() {
  const month = currentCalendarMonth('employeeScheduleMonth');
  const employeeId = state.profile.user_id;
  const schedules = new Map(state.data.schedules.filter((item) => item.employee_id === employeeId && item.published !== false).map((item) => [item.work_date, item]));
  const pending = new Set((state.data.requests || []).filter((item) => item.employee_id === employeeId && item.status === 'pending').map((item) => item.request_date));
  const blanks = '<div class="calendar-empty" aria-hidden="true"></div>'.repeat(scheduleWeekdayIndex(month + '-01'));
  const cells = monthDates(month).map((date) => {
    const item = schedules.get(date), kind = item ? scheduleKind(item) : 'empty', title = scheduleDayLabel(item);
    const shop = kind === 'work' ? item.stores?.name || '' : '';
    const awaiting = pending.has(date) ? L('待审批', 'Pendiente') : '';
    return `<button class="calendar-day ${kind}" type="button" data-day-request="${date}" aria-label="${escapeHTML([date, title, shop, awaiting].filter(Boolean).join(' · '))}"><b>${Number(date.slice(-2))}</b><strong>${escapeHTML(title)}</strong><small>${escapeHTML(shop)}</small>${awaiting ? `<small class="calendar-pending">${awaiting}</small>` : ''}<span>${L('申请', 'Solicitar')}</span></button>`;
  }).join('');
  return `<article class="card"><div class="section-head"><div><h2>${L('我的排班', 'Mi horario')}</h2><p>${L('点击日期申请病假、缺勤、年假、休息日或补卡。待审批时，原排班不变。', 'Pulsa una fecha para solicitar baja médica, ausencia, vacaciones, día libre o un fichaje olvidado. El horario no cambia mientras esté pendiente.')}</p></div><span class="status ok">${escapeHTML(month)}</span></div>
    ${renderCalendarMonthPicker('myScheduleMonthPicker', month)}
    <div class="month-calendar"><div class="calendar-weekdays">${weekdayNames().map((name) => `<b>${name}</b>`).join('')}</div><div class="calendar-grid">${blanks}${cells}</div></div></article>`;
}

function renderRecords() {
  const month = currentCalendarMonth('employeeAttendanceMonth');
  return `<article class="card"><div class="section-head"><div><p class="eyebrow">OFFICIAL RECORDS</p><h2>${L('整月考勤', 'Registro completo del mes')}</h2><p>${L('显示所选月份的全部日期，包括没有打卡的日期。', 'Se muestran todos los días del mes seleccionado, incluso si no hay fichajes.')}</p></div><span class="status ok">${escapeHTML(month)}</span></div>${renderCalendarMonthPicker('employeeMonthPicker', month)}${attendanceTable(calendarAttendanceRows(month, state.profile.user_id), false)}</article>`;
}

function calendarAttendanceRows(month, selectedEmployeeId = '') {
  const dates = monthDates(month);
  const attendance = state.data.attendance || [];
  const schedules = state.data.schedules || [];
  const employees = state.profile?.role === 'employee'
    ? [state.profile]
    : (state.data.employees || []).filter((employee) => !selectedEmployeeId || employee.user_id === selectedEmployeeId);
  const attendanceByDay = new Map(attendance.map((item) => [`${item.employee_id}::${item.work_date}`, item]));
  const scheduleByDay = new Map(schedules.filter((item) => item.published !== false).map((item) => [`${item.employee_id}::${item.work_date}`, item]));

  return employees.flatMap((employee) => dates.map((workDate) => {
    const key = `${employee.user_id}::${workDate}`;
    const record = attendanceByDay.get(key) || {};
    const schedule = scheduleByDay.get(key) || null;
    return {
      ...record,
      employee_id: employee.user_id,
      employee_name: record.employee_name || employee.full_name || '',
      employee_no: record.employee_no || employee.employee_no || '',
      work_date: workDate,
      store_name: record.store_name || schedule?.stores?.name || '',
      display_schedule: schedule,
      calendar_only: !attendanceByDay.has(key),
    };
  }));
}

function attendanceStatus(item) {
  const schedule = item.display_schedule || attendanceSchedule(item);
  const kind = scheduleKind(schedule);
  const hasPunch = Boolean(item.clock_in || item.break_start || item.break_end || item.clock_out);
  const today = madridDate();
  if (isSickLeaveRecord(item) || ['sick_leave', 'sick', 'medical_leave'].includes(item.correction_kind) || kind === 'sick_leave') {
    return { label: L('病假', 'Baja médica'), className: 'pending', zeroHours: !hasPunch };
  }
  if (kind === 'annual_leave') return { label: L('年假', 'Vacaciones'), className: 'annual-leave', zeroHours: !hasPunch };
  if (kind === 'day_off') return { label: L('休息日', 'Día libre'), className: '', zeroHours: !hasPunch };
  if (kind === 'absence' || item.correction_kind === 'absence' || (schedule && kind === 'work' && item.work_date < today && !hasPunch)) {
    return { label: L('缺勤', 'Ausencia'), className: 'alert', zeroHours: !hasPunch };
  }
  if (schedule && kind === 'work') {
    return { label: hasPunch ? L('工作日', 'Día trabajado') : L('工作日 · 待打卡', 'Día laboral · pendiente'), className: hasPunch ? 'ok' : 'pending' };
  }
  if (hasPunch) return { label: L('工作日', 'Día trabajado'), className: item.corrected ? 'pending' : 'ok' };
  return { label: L('未排班', 'Sin horario'), className: '' };
}

function attendanceTable(items, showEmployee = true, editable = false) {
  if (!items.length) return `<div class="empty">${L('暂无考勤记录', 'No hay registros')}</div>`;
  const employeeView = state.profile?.role === 'employee' && !showEmployee && !editable;
  return `<div class="table-wrap"><table><thead><tr>${showEmployee ? `<th>${L('员工', 'Empleado')}</th>` : ''}<th>${L('日期', 'Fecha')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('上班', 'Entrada')}</th><th>${L('休息', 'Pausa')}</th><th>${L('下班', 'Salida')}</th><th>${L('有效工时', 'Horas efectivas')}</th><th>${L('状态', 'Estado')}</th>${employeeView ? `<th>${L('补打卡申请', 'Solicitud de fichaje')}</th>` : ''}${editable ? `<th>${L('操作', 'Acción')}</th>` : ''}</tr></thead><tbody>${items.map((item) => {
    const status = attendanceStatus(item);
    const noTimes = !item.clock_in && !item.break_start && !item.break_end && !item.clock_out;
    const hours = status.zeroHours ? '0h 00m' : noTimes ? '—' : shiftDurationText(item);
    const request = employeeView ? (state.data.requests || []).find((candidate) => candidate.request_type === 'missed_punch' && candidate.request_date === item.work_date && candidate.status === 'pending') : null;
    const schedule = item.display_schedule || attendanceSchedule(item);
    const mayRequest = employeeView && item.work_date <= madridDate() && scheduleKind(schedule) === 'work' && item.correction_kind !== 'absence';
    const requestCell = !employeeView ? '' : `<td>${request ? `<span class="status pending">${statusLabel(request.status)}</span>` : ''}${mayRequest ? `<button type="button" class="ghost-btn" data-request-missed-punch="${escapeHTML(item.work_date)}">${L('申请补打卡', 'Solicitar corrección')}</button>` : (request ? '' : '—')}</td>`;
    return `<tr class="attendance-row ${item.calendar_only ? 'calendar-only' : ''}">${showEmployee ? `<td><b>${escapeHTML(item.employee_name || '')}</b></td>` : ''}<td>${dateText(item.work_date)}</td><td>${escapeHTML(item.store_name || '—')}</td><td>${timeText(item.clock_in)}</td><td>${timeText(item.break_start)}–${timeText(item.break_end)}</td><td>${timeText(item.clock_out)}</td><td>${hours}</td><td><span class="status ${status.className}">${status.label}</span>${item.corrected && item.correction_kind !== 'absence' ? `<br><small>${L('已审计修正', 'Corregido')}</small>` : ''}</td>${requestCell}${editable ? `<td><div class="button-row"><button type="button" class="ghost-btn" data-edit-attendance="${escapeHTML(item.employee_id)}" data-work-date="${escapeHTML(item.work_date)}">${item.corrected ? L('再次修改', 'Volver a corregir') : L('修改', 'Corregir')}</button>${item.corrected ? `<button type="button" class="ghost-btn danger" data-void-attendance="${escapeHTML(item.employee_id)}" data-work-date="${escapeHTML(item.work_date)}">${L('撤销修正', 'Anular corrección')}</button>` : ''}</div></td>` : ''}</tr>`;
  }).join('')}</tbody></table></div>`;
}

function renderEmployeeRequests() {
  return `<div class="split"><article class="card sticky-card"><h2>${L('提交申请', 'Nueva solicitud')}</h2>
    ${renderStaffRequestForm('request', madridDate())}</article><article class="card"><h2>${L('我的申请记录', 'Mis solicitudes')}</h2>${requestTable(state.data.requests, false)}</article></div>`;
}

function requestTable(items, manager = true) {
  if (!items.length) return `<div class="empty">${L('暂无申请', 'No hay solicitudes')}</div>`;
  return `<div class="table-wrap"><table><thead><tr>${manager ? `<th>${L('员工', 'Empleado')}</th>` : ''}<th>${L('类型', 'Tipo')}</th><th>${L('日期', 'Fecha')}</th><th>${L('说明', 'Explicación')}</th><th>${L('状态', 'Estado')}</th>${manager ? `<th>${L('操作', 'Acción')}</th>` : ''}</tr></thead><tbody>${items.map((item) => {
    const punch = requestedPunchEvent(item);
    const action = item.request_type === 'missed_punch'
      ? punch && item.related_time ? L('批准并补卡', 'Aprobar y corregir') : L('批准后手动补卡', 'Aprobar para corregir manualmente')
      : SCHEDULE_REQUEST_TYPES.includes(item.request_type) ? L('批准并改排班', 'Aprobar y actualizar turno') : L('批准', 'Aprobar');
    const reason = punch ? String(item.reason || '').replace(/^\[[^\]]+\]\s*/, '') : item.reason;
    return `<tr>${manager ? `<td>${escapeHTML(item.profiles?.full_name || '')}</td>` : ''}<td>${escapeHTML(requestTypeLabel(item.request_type))}${punch ? '<br><small>' + eventLabel(punch) + '</small>' : ''}</td><td>${dateText(item.request_date)}${item.related_time ? ` · ${escapeHTML(item.related_time.slice(0, 5))}` : ''}</td><td class="request-reason">${escapeHTML(reason || '—')}${item.review_note ? `<br><small>${L('回复', 'Respuesta')}: ${escapeHTML(item.review_note)}</small>` : ''}</td><td><span class="status ${escapeHTML(item.status)}">${statusLabel(item.status)}</span></td>${manager ? `<td>${item.status === 'pending' ? `<div class="button-row"><button class="secondary-btn" type="button" data-review="approved" data-id="${escapeHTML(item.id)}">${action}</button><button class="danger-btn" type="button" data-review="rejected" data-id="${escapeHTML(item.id)}">${L('拒绝', 'Rechazar')}</button></div>` : '—'}</td>` : ''}</tr>`;
  }).join('')}</tbody></table></div>`;
}

function requestTypeLabel(type) {
  return ({
    missed_punch: L('补卡', 'Fichaje olvidado'), leave: L('请假', 'Permiso'),
    sick_leave: L('病假', 'Baja médica'), absence: L('缺勤', 'Ausencia'),
    annual_leave: L('年假', 'Vacaciones'), day_off: L('休息日', 'Día libre'),
    gps_issue: L('GPS异常', 'Incidencia GPS'), cross_store: L('跨店', 'Otra tienda'), other: L('其他', 'Otro'),
  })[type] || type;
}

const PUNCH_REQUEST_LABELS = {
  clock_in: '上班 / Entrada', break_start: '开始休息 / Inicio pausa',
  break_end: '结束休息 / Fin pausa', clock_out: '下班 / Salida',
};

function requestedPunchEvent(item) {
  if (item?.request_type !== 'missed_punch') return null;
  return PUNCH_REQUEST_EVENTS.includes(item.punch_event) ? item.punch_event
    : PUNCH_REQUEST_EVENTS.find((type) => String(item.reason || '').startsWith('[' + PUNCH_REQUEST_LABELS[type] + ']')) || null;
}

function renderStaffRequestForm(id, date, initial = '') {
  const types = initial === 'missed_punch' ? ['missed_punch'] : [...SCHEDULE_REQUEST_TYPES, 'missed_punch', 'gps_issue', 'cross_store', 'other'];
  return `<form id="${id}Form" class="stack-form" data-staff-request>
    <label>${L('日期', 'Fecha')}${manualField('date', { id: id + 'Date', value: date, required: true, extra: 'data-request-date' })}</label>
    <label>${L('申请类型', 'Tipo de solicitud')}<select data-request-type required>${initial ? '' : `<option value="">${L('请选择', 'Selecciona un tipo')}</option>`}${types.map((type) => `<option value="${type}"${type === initial ? ' selected' : ''}>${requestTypeLabel(type)}</option>`).join('')}</select></label>
    <div class="form-row" data-punch-fields hidden>
      <label>${L('漏打的项目', 'Fichaje que falta')}<select data-request-punch disabled>${PUNCH_REQUEST_EVENTS.map((type) => `<option value="${type}">${eventLabel(type)}</option>`).join('')}</select></label>
      <label>${L('实际时间', 'Hora real')}${manualField('time', { disabled: true, extra: 'data-request-punch-time' })}</label>
    </div>
    <label data-request-other-time hidden>${L('相关时间（可选）', 'Hora relacionada (opcional)')}${manualField('time', { disabled: true })}</label>
    <label data-request-note>${L('说明（可选）', 'Nota (opcional)')}<textarea data-request-reason maxlength="900" rows="3"></textarea></label>
    <small class="muted" data-request-hint>${L('提交后等待管理员审批。', 'La solicitud queda pendiente de revisión.')}</small>
    <p class="save-status" role="status" data-request-status></p>
    <button class="primary-btn" type="submit">${L('提交给管理员', 'Enviar para aprobación')}</button>
  </form>`;
}

function bindStaffRequestForm(form) {
  if (!form) return;
  const type = $('[data-request-type]', form);
  const date = $('[data-request-date]', form);
  const event = $('[data-request-punch]', form);
  const time = $('[data-request-punch-time]', form);
  const reason = $('[data-request-reason]', form);
  const related = $('[data-request-other-time]', form);
  const hint = $('[data-request-hint]', form);
  const syncFields = () => {
    const punch = type.value === 'missed_punch';
    const scheduleRequest = SCHEDULE_REQUEST_TYPES.includes(type.value);
    $('[data-punch-fields]', form).hidden = event.disabled = time.disabled = !punch;
    time.required = punch;
    related.hidden = !type.value || punch || scheduleRequest;
    $('input', related).disabled = related.hidden;
    hint.textContent = type.value === 'sick_leave'
      ? L('只需填写日期，无需填写病情或诊断。审批结果仅用于考勤系统。', 'Indica la fecha sin diagnóstico ni detalles médicos. La revisión solo actualiza el sistema de horarios.')
      : L('提交后等待管理员审批，原记录不会立即改动。', 'El registro no cambia hasta que la solicitud sea aprobada.');
    $('[data-request-note]', form).hidden = reason.disabled = type.value === 'sick_leave';
    if (reason.disabled) reason.value = '';
  };
  const suggestPunch = () => {
    const workDate = normalizeManualDate(date.value);
    const record = (state.data.attendance || []).find((item) => item.employee_id === state.profile?.user_id && item.work_date === workDate);
    event.value = PUNCH_REQUEST_EVENTS.find((key) => !record?.[key]) || 'clock_in';
  };
  type.addEventListener('change', () => { syncFields(); if (type.value === 'missed_punch') suggestPunch(); });
  date.addEventListener('change', () => { if (type.value === 'missed_punch') suggestPunch(); });
  form.addEventListener('submit', submitStaffRequest);
  syncFields();
  suggestPunch();
}

function openDayRequest(date) {
  if (state.profile?.role !== 'employee' || !normalizeManualDate(date)) return;
  openEditDialog(L('按日期申请', 'Solicitud por fecha'), renderStaffRequestForm('dayRequest', date));
  bindStaffRequestForm($('#dayRequestForm'));
}

function statusLabel(status) { return ({ pending: L('待审批', 'Pendiente'), approved: L('已批准', 'Aprobada'), rejected: L('已拒绝', 'Rechazada') })[status] || status; }

function openMissedPunchRequest(workDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate || '') || workDate > madridDate()) return;
  openEditDialog(L('补打卡申请', 'Solicitud de fichaje olvidado'), renderStaffRequestForm('missedPunchRequest', workDate, 'missed_punch'));
  bindStaffRequestForm($('#missedPunchRequestForm'));
}

async function submitStaffRequest(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = $('button[type="submit"]', form);
  const status = $('[data-request-status]', form);
  if (state.profile?.role !== 'employee' || form.dataset.saving === 'true') return;
  const type = $('[data-request-type]', form).value;
  const scheduleRequest = SCHEDULE_REQUEST_TYPES.includes(type);
  if (!scheduleRequest && !['missed_punch', 'gps_issue', 'cross_store', 'other'].includes(type)) return;
  form.dataset.saving = 'true';
  button.disabled = true;
  status.textContent = L('正在提交…', 'Enviando…');
  try {
    const workDate = readManualField($('[data-request-date]', form), {
      min: scheduleRequest ? SCHEDULE_START_MONTH + '-01' : undefined,
      max: type === 'missed_punch' || type === 'absence' ? madridDate() : undefined,
    });
    const punch = type === 'missed_punch' ? $('[data-request-punch]', form).value : null;
    if (type === 'missed_punch' && !PUNCH_REQUEST_EVENTS.includes(punch)) throw new Error('INVALID_INPUT');
    const time = punch ? readManualField($('[data-request-punch-time]', form)) : scheduleRequest ? null : readManualField($('[data-request-other-time] input', form));
    if (punch && new Date(editedMadridTime(workDate, time)) > new Date()) throw new Error('REQUEST_TIME_IN_FUTURE');
    const duplicate = (state.data.requests || []).some((item) => item.request_date === workDate && item.status === 'pending'
      && (scheduleRequest ? SCHEDULE_REQUEST_TYPES.includes(item.request_type) : punch && requestedPunchEvent(item) === punch));
    if (duplicate) throw new Error('REQUEST_ALREADY_PENDING');
    const note = type === 'sick_leave' ? '' : $('[data-request-reason]', form).value.trim();
    const reason = punch ? '[' + PUNCH_REQUEST_LABELS[punch] + '] ' + (note || correctionDefaultReason('attendance'))
      : note.length >= 5 ? note : (L('员工申请', 'Solicitud del empleado') + ' · ' + requestTypeLabel(type) + (note ? ' · ' + note : ''));
    const { error } = await client.from('requests').insert({
      employee_id: state.profile.user_id,
      request_type: type,
      request_date: workDate,
      related_time: time || null,
      punch_event: punch,
      reason,
    });
    if (error) throw error;
    if (form.id === 'requestForm') {
      form.reset();
      $('[data-request-type]', form).dispatchEvent(new Event('change'));
      status.textContent = L('申请已提交，等待管理员审批。', 'Solicitud enviada; pendiente de revisión.');
    } else closeEditDialog();
    await finishMutation(L('申请已提交，等待管理员审批', 'Solicitud enviada; pendiente de revisión'));
  } catch (error) {
    status.textContent = normalizedErrorCode(error) === 'REQUEST_ALREADY_PENDING'
      ? L('当天已有同类申请待审批。', 'Ya existe una solicitud de este tipo pendiente para ese día.')
      : errorText(error);
  } finally {
    delete form.dataset.saving;
    if (button?.isConnected) button.disabled = false;
  }
}

function renderProfile() {
  return `<div class="page-grid"><article class="card hero-card"><div><p class="eyebrow">EMPLOYEE PROFILE</p><h2>${escapeHTML(state.profile.full_name)}</h2><p>${escapeHTML(state.profile.employee_no)} · ${escapeHTML(state.profile.stores?.name || '')}</p></div><div class="hero-meta"><span>${state.profile.active ? L('在职', 'En activo') : L('停用', 'Desactivado')}</span><span>${escapeHTML(state.profile.phone)}</span></div></article>
  <article class="card profile-edit-card"><div class="section-head"><div><p class="eyebrow">CONTACT DETAILS</p><h2>${L('编辑个人资料', 'Editar datos personales')}</h2><p>${L('姓名、员工编号和所属店铺由管理员维护。', 'El nombre, número de empleado y tienda los gestiona la administradora.')}</p></div></div>
    <form id="employeeProfileForm" class="stack-form">
      <div class="form-row"><label>${L('NIF／NIE（可选）', 'NIF / NIE (opcional)')}<input id="profileNif" maxlength="20" autocomplete="off" value="${escapeHTML(state.profile.nif || '')}"></label><label>${L('电话号码（可选）', 'Teléfono (opcional)')}<input id="profilePhone" type="tel" maxlength="24" autocomplete="tel" value="${escapeHTML(state.profile.phone || '')}" placeholder="+34 600 000 000"></label></div>
      <label>${L('电子邮箱（可选）', 'Correo electrónico (opcional)')}<input id="profileEmail" type="email" maxlength="254" autocomplete="email" value="${escapeHTML(state.profile.email || '')}"></label>
      <label>${L('住址（可选）', 'Dirección (opcional)')}<input id="profileAddress" maxlength="300" autocomplete="street-address" value="${escapeHTML(state.profile.address || '')}"></label>
      <div class="callout"><b>${L('登录手机号', 'Teléfono de acceso')}</b><span>${L('电话号码修改后，下次登录请使用新号码；密码保持不变。', 'Si cambias el teléfono, usa el nuevo número la próxima vez. La contraseña no cambia.')}</span></div>
      <button class="primary-btn" type="submit">${L('保存个人资料', 'Guardar datos')}</button><p class="form-status" id="profileFormStatus" role="status"></p>
    </form>
  </article><article class="card summary-card profile-privacy-card"><p class="eyebrow">PRIVACY</p><h3>${L('数据、位置与照片', 'Datos, ubicación y fotos')}</h3><p>${L('GPS只在手机打卡时读取一次，不会持续追踪。店铺电脑的上班和下班打卡会拍摄现场照片，照片直接上传至私有云端，不保存在店铺电脑，并在30天后自动删除。', 'El GPS solo se obtiene al fichar con el móvil y no realiza seguimiento continuo. En el ordenador de tienda se hace una foto en la entrada y la salida; se sube directamente al almacenamiento privado, no se guarda en el ordenador y se elimina automáticamente después de 30 días.')}</p></article></div>`;
}

async function saveEmployeeProfile(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const status = $('#profileFormStatus');
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = L('正在保存…', 'Guardando…');
  try {
    const rawPhone = $('#profilePhone').value.trim();
    const phone = rawPhone ? normalizePhone(rawPhone) : '';
    if (phone && !/^\+\d{9,15}$/.test(phone)) throw new Error('INVALID_PHONE');
    const { error } = await withTimeout(client.rpc('update_my_profile', {
      p_nif: $('#profileNif').value.trim().toUpperCase(),
      p_email: $('#profileEmail').value.trim().toLowerCase(),
      p_phone: phone,
      p_address: $('#profileAddress').value.trim(),
    }));
    if (error) throw error;
    state.profile = await loadProfile(state.profile.user_id);
    renderPortal();
    toast(L('个人资料已保存', 'Datos personales guardados'));
  } catch (error) {
    status.textContent = errorText(error);
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

function renderManagerHome() {
  const active = state.data.employees.filter((item) => item.active);
  const punched = new Set(todayAttendanceRows(state.data.events).filter((row) => row.events.clock_in).map((row) => row.employeeId));
  const pending = state.data.requests.filter((item) => item.status === 'pending');
  const unconfigured = state.data.stores.filter((store) => store.latitude === null || store.longitude === null || storeGpsRadius(store) === null);
  const unhealthy = (state.health || []).filter((item) => !item.ok);
  return `${unhealthy.length ? `<div class="callout warning"><b>${L('系统版本未同步', 'Versión sin sincronizar')}</b><span>${L('以下后台需要重新部署：', 'Hay que volver a desplegar:')} ${unhealthy.map((item) => escapeHTML(item.name)).join('、')}</span></div>` : `<div class="callout"><b>${L('系统正常', 'Sistema correcto')}</b><span>${L('网页、数据库与三套后台服务连接正常。', 'La web, la base de datos y los tres servicios están conectados.')}</span></div>`}
  <div class="stat-grid"><article class="stat-card"><small>${L('在职员工', 'Empleados activos')}</small><b>${active.length}</b></article><article class="stat-card"><small>${L('今日已上班打卡', 'Entradas hoy')}</small><b>${punched.size}</b></article><article class="stat-card"><small>${L('待审批', 'Pendientes')}</small><b>${pending.length}</b></article><article class="stat-card"><small>${L('GPS未配置店铺', 'Tiendas sin GPS')}</small><b>${unconfigured.length}</b></article></div>
  ${unconfigured.length ? `<div class="callout warning"><b>${L('上线前必须完成', 'Pendiente antes de publicar')}</b><span>${L('请在“店铺设置”中填写四店准确地址、经纬度和有效范围。未配置的店铺不能使用GPS打卡。', 'Completa dirección, coordenadas y radio de las cuatro tiendas. Sin ello no se permite el fichaje GPS.')}</span></div>` : ''}
  <article class="card"><div class="section-head"><div><p class="eyebrow">LIVE TODAY</p><h2>${L('今日员工打卡汇总', 'Resumen de fichajes de hoy')}</h2><p>${L('按当天排班店铺分组；管理员修正后立即显示，并每15秒自动更新。', 'Agrupado por la tienda programada; las correcciones aparecen inmediatamente y se actualiza cada 15 segundos.')}</p></div><span class="status ok">${L('实时更新', 'En directo')} · Europe/Madrid</span></div>${todayAttendanceSummary(state.data.events)}</article>`;
}

function todayAttendanceRows(events = []) {
  const today = madridDate();
  const scheduleSource = state.data.todaySchedules || state.data.schedules || [];
  const schedules = scheduleSource.filter((item) => item.work_date === today && (scheduleKind(item) === 'work'
    || item.approved_request_id || ['sick_leave', 'absence'].includes(scheduleKind(item))));
  const storeById = new Map((state.data.stores || []).map((store, index) => [store.id, { ...store, order: index }]));
  const scheduleByEmployee = new Map(schedules.map((schedule) => [schedule.employee_id, schedule]));
  const rows = new Map();

  const ensureRow = ({ employeeId, storeId, profile, schedule }) => {
    const resolvedStoreId = storeId || schedule?.store_id || profile?.store_id || '';
    const key = `${employeeId || profile?.user_id || 'unknown'}::${resolvedStoreId || 'unknown'}`;
    if (!rows.has(key)) {
      const store = storeById.get(resolvedStoreId);
      rows.set(key, {
        key,
        employeeId: employeeId || profile?.user_id || '',
        employeeName: profile?.full_name || '',
        employeeNo: profile?.employee_no || '',
        storeId: resolvedStoreId,
        storeName: store?.name || schedule?.stores?.name || '',
        storeOrder: store?.order ?? Number.MAX_SAFE_INTEGER,
        schedule: schedule || null,
        events: {},
        sources: new Set(),
      });
    }
    const row = rows.get(key);
    if (!row.schedule && schedule) row.schedule = schedule;
    if (!row.employeeName && profile?.full_name) row.employeeName = profile.full_name;
    if (!row.employeeNo && profile?.employee_no) row.employeeNo = profile.employee_no;
    if (!row.storeName && schedule?.stores?.name) row.storeName = schedule.stores.name;
    return row;
  };

  schedules.forEach((schedule) => ensureRow({
    employeeId: schedule.employee_id,
    storeId: schedule.store_id,
    profile: schedule.profiles,
    schedule,
  }));

  events.forEach((event) => {
    const schedule = scheduleByEmployee.get(event.employee_id) || null;
    const row = ensureRow({
      employeeId: event.employee_id,
      storeId: event.store_id || schedule?.store_id,
      profile: event.profiles || schedule?.profiles,
      schedule: event.store_id === schedule?.store_id ? schedule : null,
    });
    if (!row.storeName && event.stores?.name) row.storeName = event.stores.name;
    if (event.source) row.sources.add(event.source);
    const current = row.events[event.event_type];
    const keepLatest = event.event_type === 'break_end' || event.event_type === 'clock_out';
    if (!current || (keepLatest ? event.occurred_at > current.occurred_at : event.occurred_at < current.occurred_at)) {
      row.events[event.event_type] = event;
    }
  });

  // attendance_daily is authoritative after an administrator correction. Raw events
  // remain useful for source/photo evidence, but their old times must not overwrite
  // the corrected values shown on the four-store dashboard.
  (state.data.todayAttendance || []).filter((record) => record.work_date === today).forEach((record) => {
    const schedule = scheduleByEmployee.get(record.employee_id) || null;
    const row = ensureRow({
      employeeId: record.employee_id,
      storeId: record.store_id || schedule?.store_id,
      profile: record.profiles || schedule?.profiles,
      schedule,
    });
    row.attendanceRecord = record;
    const evidenceEvents = { ...row.events };
    if (record.corrected) {
      row.events = {};
      row.sources.add('admin_correction');
    }
    const fields = ['clock_in', 'break_start', 'break_end', 'clock_out'];
    fields.forEach((field) => {
      if (!record[field]) return;
      const original = row.events[field];
      if (record.corrected || !original) {
        row.events[field] = {
          ...(record.corrected ? (evidenceEvents[field] || {}) : original),
          employee_id: record.employee_id,
          store_id: record.store_id || schedule?.store_id || null,
          event_type: field,
          occurred_at: record[field],
          source: record.corrected ? 'admin_correction' : (original?.source || 'daily'),
        };
      }
    });
  });

  return [...rows.values()].sort((a, b) => {
    if (a.storeOrder !== b.storeOrder) return a.storeOrder - b.storeOrder;
    const aStart = a.schedule?.starts_at || '99:99';
    const bStart = b.schedule?.starts_at || '99:99';
    return aStart.localeCompare(bStart)
      || a.employeeName.localeCompare(b.employeeName, state.lang === 'zh' ? 'zh-CN' : 'es-ES')
      || a.employeeNo.localeCompare(b.employeeNo);
  });
}

function todayAttendanceStatus(row) {
  const kind = scheduleKind(row.schedule);
  if (row.schedule?.is_day_off && !Object.keys(row.events).length) return { className: scheduleStatusClass(kind), label: requestTypeLabel(kind) };
  if (isSickLeaveRecord(row.attendanceRecord)) return { className: 'pending', label: L('病假', 'Baja médica') };
  if (row.attendanceRecord?.correction_kind === 'absence') return { className: 'alert', label: L('缺勤', 'Ausencia') };
  if (row.events.clock_out) return { className: 'ok', label: L('已下班', 'Finalizado') };
  if (row.events.break_start && !row.events.break_end) return { className: 'pending', label: L('休息中', 'En pausa') };
  if (row.events.clock_in) return { className: 'ok', label: L('工作中', 'Trabajando') };
  return { className: '', label: L('未上班', 'Sin entrada') };
}

function todayAttendanceSummary(events) {
  const rows = todayAttendanceRows(events);
  if (!rows.length) return `<div class="empty">${L('今天暂无排班和打卡记录', 'Hoy no hay horarios ni fichajes')}</div>`;
  const groups = new Map();
  rows.forEach((row) => {
    const groupKey = row.storeId || row.storeName || 'unknown';
    if (!groups.has(groupKey)) groups.set(groupKey, { name: row.storeName || L('未识别店铺', 'Tienda sin identificar'), rows: [] });
    groups.get(groupKey).rows.push(row);
  });

  const timeCell = (event) => event ? `<b class="live-punch-time">${timeText(event.occurred_at)}</b>` : '<span class="live-punch-empty">—</span>';
  const photoButtons = (row) => [
    ['clock_in', L('上班照', 'Entrada')],
    ['clock_out', L('下班照', 'Salida')],
  ].map(([type, label]) => {
    const event = row.events[type];
    return event?.metadata?.photo_path
      ? `<button class="ghost-btn photo-button" data-view-photo="${event.id}" type="button">${label}</button>`
      : '';
  }).filter(Boolean).join('');

  return `<div class="live-store-list">${[...groups.values()].map((group) => `<section class="live-store-group">
    <div class="live-store-head"><h3>${escapeHTML(group.name)}</h3><span>${group.rows.length} ${L('人', 'personas')}</span></div>
    <div class="table-wrap live-summary-table"><table><thead><tr><th>${L('员工', 'Empleado')}</th><th>${L('排班', 'Horario')}</th><th>${L('上班', 'Entrada')}</th><th>${L('开始休息', 'Inicio pausa')}</th><th>${L('结束休息', 'Fin pausa')}</th><th>${L('下班', 'Salida')}</th><th>${L('当前状态', 'Estado')}</th><th>${L('方式', 'Origen')}</th><th>${L('现场照片', 'Fotos')}</th></tr></thead><tbody>${group.rows.map((row) => {
      const status = todayAttendanceStatus(row);
      const sources = [...row.sources].map((source) => {
        if (source === 'kiosk') return L('电脑', 'PC');
        if (source === 'admin_correction') return L('管理员修正', 'Corrección admin.');
        if (source === 'daily') return L('考勤记录', 'Registro');
        return source.toUpperCase();
      }).join(' + ');
      const photos = photoButtons(row);
      return `<tr><td class="live-employee"><b>${escapeHTML(row.employeeName)}</b><small>${escapeHTML(row.employeeNo)}</small></td><td>${row.schedule ? scheduleDayLabel(row.schedule) : `<span class="status alert">${L('无排班', 'Sin horario')}</span>`}</td><td>${timeCell(row.events.clock_in)}</td><td>${timeCell(row.events.break_start)}</td><td>${timeCell(row.events.break_end)}</td><td>${timeCell(row.events.clock_out)}</td><td><span class="status ${status.className}">${status.label}</span></td><td>${sources ? `<span class="status ${row.sources.has('gps') ? 'pending' : 'ok'}">${escapeHTML(sources)}</span>` : '—'}</td><td><div class="live-photo-actions">${photos || '—'}</div></td></tr>`;
    }).join('')}</tbody></table></div>
  </section>`).join('')}</div>`;
}

function eventTable(items) {
  if (!items.length) return `<div class="empty">${L('暂无打卡记录', 'No hay fichajes')}</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>${L('时间', 'Hora')}</th><th>${L('员工', 'Empleado')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('事件', 'Evento')}</th><th>${L('来源', 'Origen')}</th><th>${L('现场照片', 'Foto')}</th></tr></thead><tbody>${items.map((item) => `<tr><td>${timeText(item.occurred_at)}</td><td>${escapeHTML(item.profiles?.full_name || '')}</td><td>${escapeHTML(item.stores?.name || '')}</td><td>${eventLabel(item.event_type)}</td><td><span class="status ${item.source === 'gps' ? 'pending' : 'ok'}">${item.source === 'kiosk' ? L('店铺电脑', 'Ordenador') : item.source.toUpperCase()}</span></td><td>${item.metadata?.photo_path ? `<button class="ghost-btn photo-button" data-view-photo="${item.id}" type="button">${L('查看照片', 'Ver foto')}</button>` : '—'}</td></tr>`).join('')}</tbody></table></div>`;
}

function storeOptions(selected = '') { return state.data.stores.filter((store) => store.active !== false).map((store) => `<option value="${store.id}" ${selected === store.id ? 'selected' : ''}>${escapeHTML(store.name)}</option>`).join(''); }
function employeeOptions(activeOnly = true, selected = '') { return state.data.employees.filter((employee) => !activeOnly || employee.active).map((employee) => `<option value="${employee.user_id}" ${selected === employee.user_id ? 'selected' : ''}>${escapeHTML(employee.full_name)} · ${escapeHTML(employee.employee_no)}</option>`).join(''); }

function renderEmployees() {
  const hasStores = state.data.stores.some((store) => store.active !== false);
  return `<div><details class="card compact-details"><summary>${L('新增员工', 'Añadir empleado')}</summary><p class="eyebrow">NEW EMPLOYEE</p><h2>${L('创建员工正式账号', 'Crear cuenta de empleado')}</h2><p>${L('员工不能自行注册。手机密码用于查看，6位PIN用于店铺电脑打卡。', 'El empleado no puede registrarse solo. La contraseña es para el móvil y el PIN de 6 cifras para fichar en tienda.')}</p>${hasStores ? `<form id="employeeForm" class="stack-form">
    <label>${L('姓名', 'Nombre completo')}<input id="employeeName" required minlength="2"></label><label>${L('手机号', 'Teléfono')}<input id="employeePhone" type="tel" placeholder="+34 600 000 000" required></label>
    <label>${L('所属店铺', 'Tienda habitual')}<select id="employeeStore">${storeOptions()}</select></label><div class="form-row"><label>${L('手机登录密码', 'Contraseña móvil')}<input id="employeePassword" type="password" minlength="8" required></label><label>${L('店铺打卡PIN', 'PIN de fichaje')}<input id="employeePin" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required></label></div>
    <button class="primary-btn" type="submit">${L('创建员工', 'Crear empleado')}</button></form>` : `<div class="callout warning"><b>${L('没有可用店铺', 'No hay tiendas disponibles')}</b><span>${L('请先检查店铺数据。', 'Comprueba primero los datos de las tiendas.')}</span></div>`}</details>
    <article class="card"><div class="section-head"><div><p class="eyebrow">TEAM</p><h2>${L('员工账号', 'Cuentas de empleados')}</h2></div><span class="status ok">${state.data.employees.filter((item) => item.active).length} ${L('人在职', 'activos')}</span></div>${employeeTable()}</article></div>`;
}

function employeeTable() {
  if (!state.data.employees.length) return `<div class="empty">${L('尚未创建员工', 'Todavía no hay empleados')}</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>${L('姓名', 'Nombre')}</th><th>NIF／NIE</th><th>${L('联系方式', 'Contacto')}</th><th>${L('地址', 'Dirección')}</th><th>${L('员工编号', 'N.º empleado')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('状态', 'Estado')}</th><th>${L('操作', 'Acción')}</th></tr></thead><tbody>${state.data.employees.map((employee) => `<tr><td><b>${escapeHTML(employee.full_name)}</b></td><td>${escapeHTML(employee.nif || '—')}</td><td>${escapeHTML(employee.phone || '—')}${employee.email ? `<br><small>${escapeHTML(employee.email)}</small>` : ''}</td><td>${escapeHTML(employee.address || '—')}</td><td>${escapeHTML(employee.employee_no || '—')}</td><td>${escapeHTML(employee.stores?.name || '')}</td><td><span class="status ${employee.active ? 'ok' : 'alert'}">${employee.active ? L('在职', 'Activo') : L('停用', 'Inactivo')}</span></td><td><div class="button-row"><button class="ghost-btn" data-edit-employee="${employee.user_id}">${L('编辑资料', 'Editar datos')}</button><button class="ghost-btn" data-reset="password" data-id="${employee.user_id}">${L('改密码', 'Contraseña')}</button><button class="ghost-btn" data-reset="pin" data-id="${employee.user_id}">PIN</button><button class="${employee.active ? 'danger-btn' : 'secondary-btn'}" data-toggle-employee="${employee.user_id}" data-active="${employee.active ? 'false' : 'true'}">${employee.active ? L('停用', 'Desactivar') : L('启用', 'Activar')}</button>${employee.active ? '' : `<button class="danger-btn" data-delete-employee="${employee.user_id}">${L('删除误建账号', 'Eliminar cuenta errónea')}</button>`}</div></td></tr>`).join('')}</tbody></table></div>`;
}

function openEmployeeProfileDialog(employeeId) {
  const employee = state.data.employees.find((item) => item.user_id === employeeId);
  if (!employee) return;
  openEditDialog(L('编辑员工资料', 'Editar datos del empleado'), `<form id="managerEmployeeProfileForm" class="stack-form">
    <input id="managerProfileEmployeeId" type="hidden" value="${escapeHTML(employee.user_id)}">
    <div class="form-row"><label>${L('姓名', 'Nombre completo')}<input id="managerProfileName" minlength="2" maxlength="120" value="${escapeHTML(employee.full_name || '')}" required></label><label>${L('员工编号', 'N.º empleado')}<input id="managerProfileEmployeeNo" maxlength="40" value="${escapeHTML(employee.employee_no || '')}" required></label></div>
    <div class="form-row"><label>${L('NIF／NIE（可选）', 'NIF / NIE (opcional)')}<input id="managerProfileNif" maxlength="20" value="${escapeHTML(employee.nif || '')}"></label><label>${L('电话号码（可选）', 'Teléfono (opcional)')}<input id="managerProfilePhone" type="tel" maxlength="24" value="${escapeHTML(employee.phone || '')}" placeholder="+34 600 000 000"></label></div>
    <label>${L('电子邮箱（可选）', 'Correo electrónico (opcional)')}<input id="managerProfileEmail" type="email" maxlength="254" value="${escapeHTML(employee.email || '')}"></label>
    <label>${L('住址（可选）', 'Dirección (opcional)')}<input id="managerProfileAddress" maxlength="300" value="${escapeHTML(employee.address || '')}"></label>
    <label>${L('所属店铺', 'Tienda habitual')}<select id="managerProfileStore">${storeOptions(employee.home_store_id)}</select></label>
    <div class="callout"><b>${L('登录手机号', 'Teléfono de acceso')}</b><span>${L('修改电话后，员工下次必须使用新号码登录；密码不变。', 'Al cambiar el teléfono, el empleado deberá usar el nuevo número para acceder; la contraseña no cambia.')}</span></div>
    <p id="managerEmployeeProfileStatus" class="save-status" role="status"></p><button class="primary-btn" type="submit">${L('保存员工资料', 'Guardar datos')}</button>
  </form>`);
  $('#managerEmployeeProfileForm').addEventListener('submit', saveManagerEmployeeProfile);
}

async function saveManagerEmployeeProfile(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const status = $('#managerEmployeeProfileStatus');
  if (form.dataset.saving === 'true') return;
  const rawPhone = $('#managerProfilePhone').value.trim();
  const phone = rawPhone ? normalizePhone(rawPhone) : '';
  if (phone && !/^\+\d{9,15}$/.test(phone)) { status.textContent = errorText('INVALID_PHONE'); return; }
  form.dataset.saving = 'true';
  button.disabled = true;
  status.textContent = L('正在保存…', 'Guardando…');
  try {
    const { error } = await withTimeout(client.rpc('manager_update_employee_profile', {
      p_employee_id: $('#managerProfileEmployeeId').value,
      p_full_name: $('#managerProfileName').value.trim(),
      p_employee_no: $('#managerProfileEmployeeNo').value.trim(),
      p_nif: $('#managerProfileNif').value.trim().toUpperCase(),
      p_email: $('#managerProfileEmail').value.trim().toLowerCase(),
      p_phone: phone,
      p_address: $('#managerProfileAddress').value.trim(),
      p_home_store_id: $('#managerProfileStore').value,
    }));
    if (error) throw error;
    closeEditDialog();
    await finishMutation(L('员工资料已更新', 'Datos del empleado actualizados'));
  } catch (error) {
    status.textContent = errorText(error);
  } finally {
    delete form.dataset.saving;
    if (button?.isConnected) button.disabled = false;
  }
}

function weekdayNames() {
  return [
    L('周一', 'Lunes'), L('周二', 'Martes'), L('周三', 'Miércoles'), L('周四', 'Jueves'),
    L('周五', 'Viernes'), L('周六', 'Sábado'), L('周日', 'Domingo'),
  ];
}

function scheduleWeekdayIndex(dateString) {
  return (new Date(`${dateString}T12:00:00Z`).getUTCDay() + 6) % 7;
}

function selectedScheduleEmployee() {
  const activeEmployees = state.data.employees.filter((employee) => employee.active);
  if (!activeEmployees.some((employee) => employee.user_id === state.scheduleEmployeeId)) {
    state.scheduleEmployeeId = activeEmployees[0]?.user_id || null;
  }
  return activeEmployees.find((employee) => employee.user_id === state.scheduleEmployeeId) || null;
}

function weeklyTemplateFor(employee) {
  const month = currentScheduleMonth();
  const monthStart = month + '-01';
  const priorWeek = addDays(monthStart, -7);
  const employeeSchedules = state.data.schedules
    .filter((item) => item.employee_id === employee.user_id && !item.approved_request_id && ['work', 'day_off'].includes(scheduleKind(item)))
    .sort((left, right) => left.work_date.localeCompare(right.work_date));
  const fallbackStore = employee.home_store_id || state.data.stores.find((store) => store.active !== false)?.id || '';
  return weekdayNames().map((name, weekday) => {
    const matches = employeeSchedules.filter((item) => scheduleWeekdayIndex(item.work_date) === weekday);
    const existing = matches.find((item) => item.work_date.startsWith(month))
      || matches.findLast((item) => item.work_date < monthStart && item.work_date >= priorWeek);
    return {
      weekday,
      name,
      dayOff: existing ? Boolean(existing.is_day_off) : weekday === 6,
      storeId: existing?.store_id || fallbackStore,
      start: madridTimeValue(existing?.starts_at, '10:00'),
      end: madridTimeValue(existing?.ends_at, '17:00'),
    };
  });
}

function weeklyShiftPresetValue(start, end) {
  return WEEKLY_SHIFT_PRESETS.some(([from, to]) => from === start && to === end) ? `${start}-${end}` : '';
}

function renderWeeklyShiftOptions(start, end) {
  const selected = weeklyShiftPresetValue(start, end);
  return `<option value=""${selected ? '' : ' selected'}>${L('自定义时间', 'Horario personalizado')}</option>`
    + WEEKLY_SHIFT_PRESETS.map(([from, to]) => {
      const value = `${from}-${to}`;
      return `<option value="${value}"${value === selected ? ' selected' : ''}>${from}–${to}</option>`;
    }).join('');
}

function renderWeeklyRows(employee) {
  if (!employee) return '';
  return weeklyTemplateFor(employee).map((item) => `<div class="weekly-row" data-weekday="${item.weekday}" role="group" aria-labelledby="weekly-day-${item.weekday}">
    <b class="weekly-day-name" id="weekly-day-${item.weekday}">${escapeHTML(item.name)}</b>
    <label class="inline-check"><input data-weekly-off type="checkbox" ${item.dayOff ? 'checked' : ''}> <span>${L('休息', 'Libre')}</span></label>
    <label class="weekly-store"><span>${L('店铺', 'Tienda')}</span><select data-weekly-store>${storeOptions(item.storeId)}</select></label>
    <label class="weekly-preset"><span>${L('快捷班次', 'Turno predefinido')}</span><select data-weekly-preset ${item.dayOff ? 'disabled' : ''}>${renderWeeklyShiftOptions(item.start, item.end)}</select></label>
    <label class="weekly-start"><span>${L('开始', 'Inicio')}</span>${manualField('time', { value: item.start, required: true, disabled: item.dayOff, extra: 'data-weekly-start' })}</label>
    <label class="weekly-end"><span>${L('结束', 'Fin')}</span>${manualField('time', { value: item.end, required: true, disabled: item.dayOff, extra: 'data-weekly-end' })}</label>
  </div>`).join('');
}

function renderSchedule() {
  const month = currentScheduleMonth();
  const employee = selectedScheduleEmployee();
  if (!employee) return `<article class="card"><p>${L('请先创建员工账号。', 'Crea primero una cuenta de empleado.')}</p></article>`;
  const used = (state.data.annualLeave || []).filter(x => x.employee_id === employee.user_id && x.work_date.startsWith(month.slice(0,4))).length;
  const schedules = new Map(state.data.schedules.filter(x => x.employee_id === employee.user_id).map(x => [x.work_date, x]));
  const days = Number(monthLastDate(month).slice(-2));
  const blanks = '<div class="calendar-empty" aria-hidden="true"></div>'.repeat(scheduleWeekdayIndex(`${month}-01`));
  const cells = Array.from({length: days}, (_, i) => {
    const date = `${month}-${String(i+1).padStart(2,'0')}`;
    const item = schedules.get(date);
    const kind = item ? scheduleKind(item) : 'empty';
    const store = state.data.stores.find(x => x.id === item?.store_id);
    const label = scheduleDayLabel(item);
    return `<button class="calendar-day ${kind}" type="button" data-edit-date="${date}" aria-label="${escapeHTML(`${date} ${label} ${store?.name || ''}`)}"><b>${i+1}</b><strong>${label}</strong><small>${escapeHTML(kind === 'work' ? store?.name || '' : '')}</small><span>${L('修改','Editar')}</span></button>`;
  }).join('');
  return `<article class="card"><div class="section-head"><div><h2>${L('整月排班','Horario mensual')}</h2><p>${L('点击日期即可临时换班、换店或安排休息。','Pulsa una fecha para cambiar el turno, la tienda o el descanso.')}</p></div><span class="status">${state.data.annualLeaveReady ? L(`年假 ${used}/30 天`,`Vacaciones ${used}/30 días`) : L('年假待核对','Vacaciones pendientes')}</span></div>
    <div class="form-row calendar-toolbar"><label>${L('员工','Empleado')}<select id="weeklyEmployee">${employeeOptions(true,employee.user_id)}</select></label>${renderCalendarMonthPicker('weeklyMonthPicker', month)}</div>
    <div class="roster-quick"><strong>${L('快速生成整月排班', 'Generar horario mensual')}</strong><div class="button-row">
      <button id="quickWeeklyRoster" class="primary-btn" type="button" aria-expanded="false" aria-controls="weeklyRosterPanel">${L('按周模板生成', 'Usar plantilla semanal')}</button>
      <button id="quickPreviousRoster" class="secondary-btn" type="button">${L('按上月模板生成', 'Copiar el mes anterior')}</button>
    </div><small>${L('两种方式都保留本月已登记的年假、病假和缺勤，以及已批准的休息日。', 'Ambas opciones conservan las vacaciones, bajas y ausencias registradas y los días libres aprobados de este mes.')}</small></div>
    <div class="month-calendar"><div class="calendar-weekdays">${weekdayNames().map(x=>`<b>${x}</b>`).join('')}</div><div class="calendar-grid">${blanks}${cells}</div></div></article>
    <article class="card roster-template" id="weeklyRosterPanel" hidden aria-labelledby="weeklyRosterTitle"><h2 id="weeklyRosterTitle" tabindex="-1">${L('按周模板生成整月','Generar el mes con una plantilla semanal')}</h2>
      <form id="weeklyScheduleForm" class="stack-form">
        <p>${L('每天可选快捷班次，也可直接输入数字，例如 0945 → 09:45。','Elige un turno predefinido o escribe la hora con números, por ejemplo 0945 → 09:45.')}</p>
        <div id="weeklyRows" class="weekly-schedule">${renderWeeklyRows(employee)}</div>
        <label>${L('备注（可选）','Nota opcional')}<input id="weeklyNotes" maxlength="500"></label>
        <p class="muted">${L('生成会覆盖当月常规排班，保留已登记的年假、病假和缺勤，以及已批准的休息日。','Se cambia el horario ordinario; se conservan las vacaciones, bajas y ausencias registradas y los días libres aprobados.')}</p>
        <button class="primary-btn" type="submit">${L('生成整月排班','Generar horario mensual')}</button>
      </form>
    </article>`;
}

function renderManagerRequests() {
  return `<article class="card"><div class="section-head"><div><p class="eyebrow">APPROVALS</p><h2>${L('员工申请审批', 'Solicitudes de empleados')}</h2></div><span class="status pending">${state.data.requests.filter((item) => item.status === 'pending').length} ${L('项待处理', 'pendientes')}</span></div>${requestTable(state.data.requests, true)}</article>`;
}

function renderGpsAdmin() {
  const today = madridDate();
  const canGrant = state.data.employees.some((employee) => employee.active) && state.data.stores.some((store) => store.active !== false);
  return `<div class="split"><article class="card sticky-card"><p class="eyebrow">TEMPORARY AUTHORIZATION</p><h2>${L('特殊情况跨店GPS授权', 'Autorización GPS excepcional')}</h2><p>${L('员工正常手机打卡按当天排班店铺判断，无需授权。这里仅用于电脑故障、临时跨店或其他已确认的特殊情况。', 'El fichaje móvil normal usa la tienda asignada y no necesita autorización. Esta sección es solo para averías, cambios temporales de tienda u otras excepciones confirmadas.')}</p>${canGrant ? `<form id="gpsForm" class="stack-form">
    <label>${L('员工', 'Empleado')}<select id="gpsEmployee">${employeeOptions()}</select></label><label>${L('店铺', 'Tienda')}<select id="gpsStore">${storeOptions()}</select></label>
    <div class="form-row"><label>${L('开始日期', 'Fecha de inicio')}${manualField('date', { id: 'gpsFromDate', value: today, required: true })}</label><label>${L('开始时间', 'Hora de inicio')}${manualField('time', { id: 'gpsFromTime', value: '09:00', required: true })}</label></div>
    <div class="form-row"><label>${L('结束日期', 'Fecha de fin')}${manualField('date', { id: 'gpsUntilDate', value: today, required: true })}</label><label>${L('结束时间', 'Hora de fin')}${manualField('time', { id: 'gpsUntilTime', value: '23:00', required: true })}</label></div>
    <label>${L('允许事件', 'Eventos permitidos')}<select id="gpsEvents" multiple size="4"><option value="clock_in" selected>${L('上班', 'Entrada')}</option><option value="break_start" selected>${L('开始休息', 'Inicio pausa')}</option><option value="break_end" selected>${L('结束休息', 'Fin pausa')}</option><option value="clock_out" selected>${L('下班', 'Salida')}</option></select></label>
    <label>${L('授权原因', 'Motivo')}<textarea id="gpsReason" minlength="5" required></textarea></label><button class="primary-btn" type="submit">${L('创建临时授权', 'Crear autorización')}</button></form>` : `<div class="callout warning"><b>${L('暂时无法授权', 'No se puede autorizar')}</b><span>${L('请先创建一名在职员工并确认店铺已启用。', 'Crea primero un empleado activo y comprueba que la tienda esté habilitada.')}</span></div>`}</article>
    <article class="card"><p class="eyebrow">ACTIVE GPS</p><h2>${L('当前授权', 'Autorizaciones actuales')}</h2>${gpsPermissionTable()}</article></div>`;
}

function gpsPermissionTable() {
  if (!state.data.permissions.length) return `<div class="empty">${L('暂无有效授权', 'No hay autorizaciones vigentes')}</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>${L('员工', 'Empleado')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('有效时间', 'Vigencia')}</th><th>${L('原因', 'Motivo')}</th><th></th></tr></thead><tbody>${state.data.permissions.map((item) => `<tr><td>${escapeHTML(item.profiles?.full_name || '')}</td><td>${escapeHTML(item.stores?.name || '')}</td><td>${madridDisplay(new Date(item.valid_from), true)}<br>→ ${madridDisplay(new Date(item.valid_until), true)}</td><td>${escapeHTML(item.reason)}</td><td><button class="danger-btn" data-revoke-gps="${item.id}">${L('撤销', 'Revocar')}</button></td></tr>`).join('')}</tbody></table></div>`;
}

function renderStores() {
  const forms = state.data.stores.map((store) => {
    const radiusM = storeGpsRadius(store);
    return `<article class="card" style="grid-column:span 6">
      <p class="eyebrow">${escapeHTML(store.code)}</p><h2>${escapeHTML(store.name)}</h2>
      <form class="stack-form store-form" data-store-id="${escapeHTML(store.id)}">
        <label>${L('准确地址', 'Dirección exacta')}<input name="address" value="${escapeHTML(store.address || '')}" required></label>
        <div class="form-row">
          <label>${L('纬度', 'Latitud')}<input name="latitude" type="number" min="-90" max="90" step="any" value="${escapeHTML(store.latitude)}" required></label>
          <label>${L('经度', 'Longitud')}<input name="longitude" type="number" min="-180" max="180" step="any" value="${escapeHTML(store.longitude)}" required></label>
        </div>
        <label>${L('手机打卡直径（米）', 'Diámetro de fichaje móvil (m)')}
          <input name="diameter" type="number" inputmode="numeric" min="${MIN_STORE_GPS_RADIUS_M * 2}" max="${MAX_STORE_GPS_RADIUS_M * 2}" step="2" value="${radiusM === null ? '' : radiusM * 2}" aria-describedby="gps-range-${escapeHTML(store.id)}" required>
        </label>
        <small class="muted" id="gps-range-${escapeHTML(store.id)}" data-gps-radius-preview aria-live="polite">${gpsRadiusPreview(radiusM)}</small>
        <button class="primary-btn" type="submit">${L('保存店铺GPS', 'Guardar GPS')}</button>
      </form>
    </article>`;
  }).join('');
  return `<div class="page-grid">${forms}</div><article class="card"><p class="eyebrow">KIOSK DEVICES</p><h2>${L('已绑定店铺电脑', 'Ordenadores vinculados')}</h2>${deviceTable()}</article>`;
}

function gpsRadiusPreview(radiusM) {
  return radiusM === null ? errorText('INVALID_RADIUS') : L(`可打卡距离：距店铺中心 ${radiusM} 米（直径的一半）。`, `Distancia permitida: ${radiusM} m desde el centro de la tienda (la mitad del diámetro).`);
}

function deviceTable() {
  if (!state.data.devices.length) return `<div class="empty">${L('尚未绑定店铺电脑', 'No hay ordenadores vinculados')}</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>${L('电脑', 'Ordenador')}</th><th>${L('店铺', 'Tienda')}</th><th>${L('最后在线', 'Última conexión')}</th><th>${L('状态', 'Estado')}</th><th>${L('操作', 'Acción')}</th></tr></thead><tbody>${state.data.devices.map((item) => `<tr><td>${escapeHTML(item.name)}</td><td>${escapeHTML(item.stores?.name || '')}</td><td>${item.last_seen_at ? madridDisplay(new Date(item.last_seen_at), true) : '—'}</td><td><span class="status ${item.active ? 'ok' : 'alert'}">${item.active ? L('启用', 'Activo') : L('停用', 'Inactivo')}</span></td><td><button class="${item.active ? 'danger-btn' : 'secondary-btn'}" data-toggle-kiosk="${item.id}" data-active="${item.active ? 'false' : 'true'}">${item.active ? L('停用', 'Desactivar') : L('启用', 'Activar')}</button></td></tr>`).join('')}</tbody></table></div>`;
}

function filteredAttendance() {
  return calendarAttendanceRows(currentCalendarMonth('attendanceMonth'), state.attendanceEmployeeId);
}

function renderExport() {
  const month = currentCalendarMonth('attendanceMonth');
  return `<article class="card"><div class="section-head"><div><h2>${L('考勤记录','Registro de jornada')}</h2><p>${L('找到日期，点击“修改”。补卡和再次修正都在记录里完成。','Busca la fecha y pulsa Editar para añadir o corregir fichajes.')}</p></div><button class="primary-btn" type="button" id="newCorrection">${L('补充记录','Añadir registro')}</button></div>
    <form id="monthlyReportForm" class="report-controls">${renderCalendarMonthPicker('reportMonthPicker', month)}<label>${L('员工','Empleado')}<select id="reportEmployee"><option value="">${L('全部员工','Todos')}</option>${employeeOptions(false,state.attendanceEmployeeId)}</select></label><div class="form-actions"><button class="secondary-btn" id="previewEmployeeReport" type="submit">${L('打印签字表','Imprimir registro')}</button><button class="ghost-btn" id="exportCsv" type="button">${L('下载CSV','Descargar CSV')}</button></div></form>
    ${attendanceTable(filteredAttendance(),true,true)}</article>
      <details class="card compact-details"><summary>${L('打卡照片', 'Fotos de fichaje')}</summary><p>${L('只有上班和下班打卡拍照。点击“查看照片”时生成短时有效链接，照片不会下载到店铺电脑。', 'Solo se fotografían la entrada y la salida. “Ver foto” crea un enlace temporal; la foto no se descarga en el ordenador de tienda.')}</p>${eventTable(state.data.photoEvents || [])}</details>
  <details class="card compact-details"><summary>${L('修改历史', 'Historial de cambios')}</summary>${auditTable()}</details>
    <details class="card compact-details"><summary>${L('连接检查','Comprobar conexión')}</summary><p>${L('保存异常时检查后台服务。','Comprueba el servidor si falla un guardado.')}</p><button id="checkAdminConnection" type="button" class="secondary-btn">${L('检查后台连接','Comprobar servidor')}</button><pre id="connectionResult" role="status"></pre></details>`;
}
function auditTable() {
  if (!state.data.audits?.length) return `<div class="empty">${L('暂无管理操作', 'No hay acciones')}</div>`;
  return `<div class="table-wrap"><table><thead><tr><th>${L('时间', 'Hora')}</th><th>${L('操作', 'Acción')}</th><th>${L('对象', 'Objeto')}</th><th>${L('编号', 'ID')}</th></tr></thead><tbody>${state.data.audits.map((item) => `<tr><td>${madridDisplay(new Date(item.created_at), true)}</td><td>${escapeHTML(item.action)}</td><td>${escapeHTML(item.target_type)}</td><td><small>${escapeHTML(item.target_id || '—')}</small></td></tr>`).join('')}</tbody></table></div>`;
}

function openEditDialog(title, content) {
  const root = $('#modalRoot');
  const previousFocus = document.activeElement;
  root.innerHTML = `<section class="modal edit-dialog" role="dialog" aria-modal="true" aria-labelledby="editorTitle"><div class="modal-head"><h2 id="editorTitle">${escapeHTML(title)}</h2><button type="button" class="close-btn" id="closeEditor" aria-label="${L('关闭','Cerrar')}">×</button></div>${content}</section>`;
  const close = () => {
    const form = $('form',root);
    if (form?.dataset.saving === 'true') return;
    if (root.dataset.dirty === 'true' && !confirm(L('放弃尚未保存的修改？','¿Descartar los cambios sin guardar?'))) return;
    closeEditDialog();
    previousFocus?.focus();
  };
  root.dataset.dirty = 'false';
  root.oninput = () => { root.dataset.dirty = 'true'; };
  root.onchange = () => { root.dataset.dirty = 'true'; };
  $('#closeEditor').onclick = close;
  root.onclick = event => { if(event.target === root) close(); };
  root.onkeydown = event => {
    if(event.key === 'Escape') { event.preventDefault(); close(); }
    if(event.key !== 'Tab') return;
    const focusable = $$('button:not(:disabled), input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled)',root).filter(x=>!x.hidden && x.getClientRects().length);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length-1];
    if(event.shiftKey && document.activeElement === first) { event.preventDefault();last.focus(); }
    else if(!event.shiftKey && document.activeElement === last) {event.preventDefault();first.focus();}
  };
  bindManualFields(root);
  $('#closeEditor').focus();
}

function closeEditDialog() {
  const root = $('#modalRoot');
  root.innerHTML = '';root.onclick = null;root.onkeydown = null;root.oninput = null;root.onchange = null;delete root.dataset.dirty;
}

function openCorrectionDialog(employeeId, date) {
  const fixed = Boolean(employeeId && date);
  const employee = state.data.employees.find(x=>x.user_id === employeeId);
  if (fixed && !employee) return;
  const title = fixed ? `${employee.full_name} · ${dateText(date)}` : L('补充考勤记录','Añadir registro');
  openEditDialog(title, `<form id="correctionForm" class="stack-form">
    ${fixed ? `<input type="hidden" id="correctionEmployee" value="${escapeHTML(employeeId)}">` : `<label>${L('员工','Empleado')}<select id="correctionEmployee">${employeeOptions(false,state.attendanceEmployeeId)}</select></label>`}
    <label>${L('日期','Fecha')}${manualField('date', { id: 'correctionDate', value: fixed ? date : madridDate(), required: true })}</label>
    <label>${L('处理类型','Tipo')}<select id="correctionKind">
      <option value="attendance">${L('补打卡','Corrección de fichaje')}</option>
      <option value="absence">${L('缺勤','Ausencia')}</option>
      <option value="sick_leave">${L('病假','Baja médica')}</option>
      <option value="annual_leave">${L('年假','Vacaciones')}</option>
      <option value="day_off">${L('休息','Descanso')}</option>
    </select></label>
    <p id="correctionLoadStatus" role="status"></p><button id="loadCorrection" type="button" class="ghost-btn">${L('重新载入','Recargar')}</button>
    <div id="correctionTimeFields"><div class="form-row"><label>${L('上班','Entrada')}${manualField('time', { id: 'correctionClockIn' })}</label><label>${L('下班','Salida')}${manualField('time', { id: 'correctionClockOut' })}</label></div><div class="form-row"><label>${L('开始休息','Inicio pausa')}${manualField('time', { id: 'correctionBreakStart' })}</label><label>${L('结束休息','Fin pausa')}${manualField('time', { id: 'correctionBreakEnd' })}</label></div></div>
    <label>${L('修改原因','Motivo del cambio')}<textarea id="correctionReason" minlength="5" required placeholder="${L('请说明本次修改原因','Indica el motivo de este cambio')}">${correctionDefaultReason('attendance')}</textarea></label><p id="correctionSaveStatus" class="save-status" role="status"></p><button class="primary-btn" type="submit" disabled>${L('保存修改','Guardar cambios')}</button></form>`);
  $('#correctionForm').addEventListener('submit',saveCorrection);
  $('#correctionKind').addEventListener('change',toggleCorrectionFields);
  $('#loadCorrection').onclick = () => {
    if($('#modalRoot').dataset.dirty === 'true' && !confirm(L('重新载入会替换当前填写内容，继续？','La recarga sustituye los datos del formulario. ¿Continuar?'))) return;
    loadCorrectionRecord();
  };
  if (!fixed) $('#correctionEmployee').addEventListener('change', () => loadCorrectionRecord());
  bindDateTarget($('#correctionDate'), () => {
    if (normalizeManualDate($('#correctionDate').value) !== $('#correctionForm').dataset.loadedDate) loadCorrectionRecord();
  });
  loadCorrectionRecord();
}


function openVoidCorrectionDialog(employeeId, date) {
  const employee = state.data.employees.find((item) => item.user_id === employeeId);
  const record = state.data.attendance.find((item) => item.employee_id === employeeId && item.work_date === date);
  if (!employee || !record?.corrected) return;
  openEditDialog(L('撤销考勤修正', 'Anular corrección'), `<form id="voidCorrectionForm" class="stack-form">
    <p><strong>${escapeHTML(employee.full_name)}</strong> · ${dateText(date)}</p>
    <p>${L('撤销后将恢复该日原始打卡。修正记录和撤销原因仍会保留在审计历史中。', 'Se restaurarán los fichajes originales. La corrección y el motivo de anulación permanecerán en el historial de auditoría.')}</p>
    <label>${L('撤销原因（必填）', 'Motivo de anulación (obligatorio)')}<textarea id="voidCorrectionReason" minlength="5" required placeholder="${L('请说明为什么撤销本次修正', 'Indica por qué se anula esta corrección')}"></textarea></label>
    <p id="voidCorrectionStatus" class="save-status" role="status"></p>
    <button class="primary-btn danger" type="submit">${L('确认撤销并恢复原始打卡', 'Anular y restaurar fichajes originales')}</button>
  </form>`);
  $('#voidCorrectionForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const reason = $('#voidCorrectionReason').value.trim();
    if (reason.length < 5) {
      toast(L('请填写至少5个字的撤销原因', 'Escribe un motivo de al menos 5 caracteres'), true);
      return;
    }
    await editorSave(form, '#voidCorrectionStatus', {
      action: 'correct_attendance',
      correctionKind: 'void',
      employeeId,
      workDate: date,
      clockIn: null,
      breakStart: null,
      breakEnd: null,
      clockOut: null,
      reason,
    }, L('修正已撤销，已恢复原始打卡', 'Corrección anulada; se restauraron los fichajes originales'));
  });
}

async function checkAdminConnection() {
  const button = $('#checkAdminConnection'), output = $('#connectionResult');
  button.disabled = true;output.textContent = L('正在检查…','Comprobando…');
  const started = Date.now();
  try {
    const result = await functionRequest('admin-api',{action:'health'},{timeoutMs:8000});
    output.textContent = L(`后台已响应，版本 ${result.release || '未知'}，耗时 ${Date.now()-started}ms。此检查不代表保存已成功。`,`Servidor disponible, versión ${result.release || '?'}, ${Date.now()-started}ms. Esta prueba no confirma un guardado.`);
  } catch(error) {
    output.textContent = `${errorText(error)}\n${JSON.stringify(error.diagnostic || {code:normalizedErrorCode(error)},null,2)}`;
  } finally {button.disabled = false;}
}

async function refreshEditedRecord(body, successMessage, previousCorrectionId = null) {
  try {
    const table = body.action === 'upsert_schedule' ? 'schedules' : 'attendance_daily';
    let result;
    for (let attempt = 0; attempt < (body.action === 'correct_attendance' ? 4 : 1); attempt += 1) {
      if (attempt) await waitMs(attempt * 300);
      result = await client.from(table).select(table === 'schedules' ? '*, stores(name)' : '*')
        .eq('employee_id',body.employeeId).eq('work_date',body.workDate)
        .abortSignal(AbortSignal.timeout(8000)).maybeSingle();
      if(result.error) throw result.error;
      if (body.action !== 'correct_attendance') break;
      const record = result.data;
      const saved = body.correctionKind === 'void'
        ? !record?.corrected
        : Boolean(record?.corrected && (!previousCorrectionId || record.correction_id !== previousCorrectionId));
      if (saved) break;
    }
    if(!result?.data && !(body.action === 'correct_attendance' && body.correctionKind === 'void')) throw new Error('RECORD_NOT_FOUND');
    await reloadPortal();
    toast(successMessage);
  } catch(error) {
    toast(L('已保存，但最新记录加载失败，请点击刷新。','Guardado, pero no se pudo actualizar el registro. Pulsa actualizar.'),true);
  }
}

async function editorSave(form, statusId, body, successMessage) {
  const status = $(statusId);
  if(form.dataset.saving === 'true') return;
  const controls = $$('input,select,textarea,button',form).map(element=>[element,element.disabled]);
  form.dataset.saving = 'true';controls.forEach(([element])=>{element.disabled=true;});
  status.textContent = L('正在保存，请稍候…','Guardando…');
  try {
    const previousCorrectionId = body.action === 'correct_attendance'
      ? state.data.attendance?.find((item) => item.employee_id === body.employeeId && item.work_date === body.workDate)?.correction_id || null
      : null;
    const result = await adminAction(body);
    if (result?.ok !== true) throw new Error('INVALID_SERVER_RESPONSE');
    closeEditDialog();
    await refreshEditedRecord(body, successMessage, previousCorrectionId);
  } catch(error) {
    const uncertain = ['REQUEST_TIMEOUT','NETWORK_ERROR'].includes(normalizedErrorCode(error));
    status.textContent = uncertain
      ? L('未收到保存确认，结果待核对。填写内容已保留，请先核对服务器记录，避免重复提交。','No se recibió confirmación. Los datos del formulario se conservan; comprueba el registro antes de volver a guardar.')
      : errorText(error);
    if(uncertain) {
      const check = document.createElement('button');check.type='button';check.className='secondary-btn';check.textContent=L('核对服务器记录','Comprobar registro');
      status.append(document.createElement('br'),check);
      check.onclick = async () => {
        check.disabled=true;
        try {
          const table = body.action === 'upsert_schedule' ? 'schedules' : 'attendance_daily';
          const result = await client.from(table).select('*').eq('employee_id',body.employeeId).eq('work_date',body.workDate).abortSignal(AbortSignal.timeout(8000)).maybeSingle();
          if(result.error) throw result.error;
          const record=result.data;
          const text = !record ? L('服务器目前没有当天记录。','No hay registro para este día.') : body.action === 'upsert_schedule'
            ? `${L('服务器当前排班','Horario actual')}: ${scheduleKind(record)} · ${state.data.stores.find(x=>x.id===record.store_id)?.name || ''} · ${timeText(record.starts_at)}–${timeText(record.ends_at)}`
            : `${L('服务器当前记录','Registro actual')}: ${timeText(record.clock_in)} / ${timeText(record.break_start)}–${timeText(record.break_end)} / ${timeText(record.clock_out)} · ${record.correction_reason || ''}`;
          const resultText=document.createElement('p');resultText.textContent=text;status.append(resultText);
        } catch(readError) {const text=document.createElement('p');text.textContent=L('核对也未完成，请检查后台连接。','No se pudo comprobar; revisa la conexión.');status.append(text);}
        finally {check.disabled=false;}
      };
    }
    const detail=document.createElement('details');const summary=document.createElement('summary');summary.textContent=L('错误详情（可截图）','Detalles del error');
    const pre=document.createElement('pre');pre.textContent=JSON.stringify(error.diagnostic || {code:normalizedErrorCode(error)},null,2);detail.append(summary,pre);status.append(detail);
  } finally {
    delete form.dataset.saving;
    controls.forEach(([element,disabled])=>{element.disabled=disabled;});
  }
}

function bindPortal() {
  bindManualFields(app);
  bindCalendarMonth('weeklyMonthPicker', 'scheduleMonth');
  bindCalendarMonth('reportMonthPicker', 'attendanceMonth', true);
  bindCalendarMonth('employeeMonthPicker', 'employeeAttendanceMonth', true);
  bindCalendarMonth('myScheduleMonthPicker', 'employeeScheduleMonth');
  $('#languageToggle')?.addEventListener('click', () => setLang(state.lang === 'zh' ? 'es' : 'zh'));
  $('#logout')?.addEventListener('click', logout);
  $('#refreshData')?.addEventListener('click', refreshPortal);
  $$('[data-view]').forEach((button) => button.addEventListener('click', () => { state.view = button.dataset.view; renderPortal(); }));
  bindStaffRequestForm($('#requestForm'));
  $$('[data-day-request]').forEach((button) => button.addEventListener('click', () => openDayRequest(button.dataset.dayRequest)));
  $('#employeeProfileForm')?.addEventListener('submit', saveEmployeeProfile);
  $$('[data-request-missed-punch]').forEach((button) => button.addEventListener('click', () => openMissedPunchRequest(button.dataset.requestMissedPunch)));
  $$('[data-gps-punch]').forEach((button) => button.addEventListener('click', () => gpsPunch(button.dataset.gpsPunch, button.dataset.gpsPermission || null)));
  $('#employeeForm')?.addEventListener('submit', createEmployee);
  $$('[data-edit-employee]').forEach((button) => button.addEventListener('click', () => openEmployeeProfileDialog(button.dataset.editEmployee)));
  $$('[data-toggle-employee]').forEach((button) => button.addEventListener('click', () => toggleEmployee(button)));
  $$('[data-delete-employee]').forEach((button) => button.addEventListener('click', () => deleteEmployee(button)));
  $$('[data-reset]').forEach((button) => button.addEventListener('click', () => resetEmployeeCredential(button)));
  $('#weeklyScheduleForm')?.addEventListener('submit', saveMonthlySchedule);
  $('#quickWeeklyRoster')?.addEventListener('click', showWeeklyRoster);
  $('#quickPreviousRoster')?.addEventListener('click', showPreviousRoster);
  $('#weeklyEmployee')?.addEventListener('change', changeWeeklyEmployee);
  bindWeeklyRows();
  $$('[data-edit-date]').forEach((button) => button.addEventListener('click', () => editSchedule(button)));
  $$('[data-review]').forEach((button) => button.addEventListener('click', () => reviewRequest(button)));
  $('#gpsForm')?.addEventListener('submit', grantGps);
  $$('[data-revoke-gps]').forEach((button) => button.addEventListener('click', () => revokeGps(button)));
  $$('.store-form').forEach((form) => {
    form.addEventListener('submit', saveStore);
    form.elements.diameter.addEventListener('input', ({ currentTarget }) => {
      $('[data-gps-radius-preview]', form).textContent = gpsRadiusPreview(currentTarget.validity.valid ? currentTarget.valueAsNumber / 2 : null);
    });
  });
  $$('[data-toggle-kiosk]').forEach((button) => button.addEventListener('click', () => toggleKiosk(button)));
  $$('[data-view-photo]').forEach((button) => button.addEventListener('click', () => viewAttendancePhoto(button)));
  $('#exportCsv')?.addEventListener('click', exportCsv);
  $('#monthlyReportForm')?.addEventListener('submit', (event) => generateMonthlyReports(event, !$('#reportEmployee').value));
  $('#previewAllReports')?.addEventListener('click', (event) => generateMonthlyReports(event, true));
  $('#newCorrection')?.addEventListener('click', () => openCorrectionDialog());
  $$('[data-edit-attendance]').forEach(button => button.addEventListener('click', () => openCorrectionDialog(button.dataset.editAttendance,button.dataset.workDate)));
  $$('[data-void-attendance]').forEach(button => button.addEventListener('click', () => openVoidCorrectionDialog(button.dataset.voidAttendance,button.dataset.workDate)));
  $('#reportEmployee')?.addEventListener('change', event => { state.attendanceEmployeeId = event.target.value; renderPortal(); });
  $('#checkAdminConnection')?.addEventListener('click', checkAdminConnection);
}

async function logout() {
  try { await client.auth.signOut(); }
  catch (error) { console.error('Sign out failed:', error); }
  state.session = null;
  state.profile = null;
  state.data = {};
  state.health = null;
  state.busy = false;
  state.employeeAttendanceMonth = null;
  state.employeeScheduleMonth = null;
  renderAuth();
}

let portalReloadPromise = null;
async function reloadPortal() {
  if (portalReloadPromise) return portalReloadPromise;
  portalReloadPromise = (async () => {
    await withTimeout(loadPortalData());
    renderPortal();
  })();
  try { return await portalReloadPromise; }
  finally { portalReloadPromise = null; }
}

async function refreshPortal() {
  const button = $('#refreshData');
  if (button) button.disabled = true;
  try {
    await reloadPortal();
    toast(L('已刷新', 'Actualizado'));
  } catch (error) {
    toast(errorText(error), true);
  } finally { if (button?.isConnected) button.disabled = false; }
}

async function finishMutation(successMessage) {
  try {
    await reloadPortal();
    toast(successMessage);
  } catch (error) {
    console.error('Mutation succeeded but refresh failed:', error);
    toast(L('操作已完成，但最新数据加载失败，请点击刷新', 'La operación terminó, pero no se pudieron actualizar los datos. Pulsa actualizar'), true);
  }
}

async function adminAction(body) {
  return functionRequest('admin-api', body, { authenticated: true });
}

async function confirmEmployeePunch(eventType, previousValue) {
  const field = ({ clock_in: 'clock_in', break_start: 'break_start', break_end: 'break_end', clock_out: 'clock_out' })[eventType];
  if (!field) return null;
  await new Promise((resolve) => setTimeout(resolve, 700));
  const today = madridDate();
  const dayStart = madridLocalToIso(today, '00:00');
  const dayEnd = madridLocalToIso(addDays(today, 1), '00:00');
  const [daily, events] = await withTimeout(Promise.all([
    client.from('attendance_daily').select(field).eq('employee_id', state.profile.user_id).eq('work_date', today).maybeSingle(),
    client.from('attendance_events').select('occurred_at').eq('employee_id', state.profile.user_id)
      .eq('event_type', eventType).gte('occurred_at', dayStart).lt('occurred_at', dayEnd)
      .order('occurred_at', { ascending: false }).limit(1),
  ]), 7_000);
  const confirmedAt = daily.data?.[field] || events.data?.[0]?.occurred_at || null;
  if (!confirmedAt || confirmedAt === previousValue) return null;
  return confirmedAt;
}

async function gpsPunch(eventType, permissionId = null) {
  if (!navigator.geolocation) { toast(L('此设备不支持定位', 'Este dispositivo no admite ubicación'), true); return; }
  if (state.busy) return;
  state.busy = true;
  $$('[data-gps-punch]').forEach((button) => { button.disabled = true; });
  const currentRecord = (state.data.attendance || []).find((item) => item.employee_id === state.profile.user_id && item.work_date === madridDate());
  const previousValue = currentRecord?.[eventType] || null;
  toast(L('正在检查你是否位于打卡范围内…', 'Comprobando si estás dentro del radio de fichaje…'));
  try {
    const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true, timeout: 15_000, maximumAge: 0,
    }));
    const result = await functionRequest('gps-punch', {
      eventType,
      latitude: position.coords.latitude,
      longitude: position.coords.longitude,
      accuracy: position.coords.accuracy,
      ...(permissionId ? { permissionId } : {}),
    }, { authenticated: true });
    rememberConfirmedPunch(eventType, result.event.occurredAt, result.event.storeId || result.store?.id || null);
    await finishMutation(`${eventLabel(eventType)} · ${timeText(result.event.occurredAt)} · ${Math.round(result.distanceM)}m`);
  } catch (error) {
    const locationError = error?.code === 1 ? 'LOCATION_PERMISSION_DENIED' : [2, 3].includes(error?.code) ? 'LOCATION_UNAVAILABLE' : error;
    const code = normalizedErrorCode(locationError);
    const shouldConfirm = ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'INVALID_SERVER_RESPONSE', 'OPERATION_FAILED', 'INVALID_EVENT_SEQUENCE'].includes(code)
      || code.startsWith('HTTP_');
    let confirmedAt = null;
    if (shouldConfirm) {
      try { confirmedAt = await confirmEmployeePunch(eventType, previousValue); }
      catch (confirmationError) { console.error('Punch confirmation failed:', confirmationError); }
    }
    if (confirmedAt) {
      rememberConfirmedPunch(eventType, confirmedAt);
      try { await reloadPortal(); } catch (refreshError) { console.error('Confirmed punch refresh failed:', refreshError); }
      toast(`${eventLabel(eventType)} · ${timeText(confirmedAt)} · ${L('已确认打卡成功', 'Fichaje confirmado')}`);
    } else {
      toast(errorText(locationError), true);
    }
  } finally {
    state.busy = false;
    $$('[data-gps-punch]').forEach((button) => { button.disabled = false; });
  }
}

async function createEmployee(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  try {
    await adminAction({ action: 'create_employee', fullName: $('#employeeName').value, phone: $('#employeePhone').value, storeId: $('#employeeStore').value, password: $('#employeePassword').value, pin: $('#employeePin').value, language: 'es' });
    form.reset();
    await finishMutation(L('员工账号已创建', 'Cuenta de empleado creada'));
  } catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function toggleEmployee(button) {
  const active = button.dataset.active === 'true';
  if (!confirm(active ? L('确定重新启用此员工？', '¿Reactivar este empleado?') : L('停用后员工会立即退出，确定继续？', 'El empleado cerrará sesión. ¿Continuar?'))) return;
  button.disabled = true;
  try {
    await adminAction({ action: 'update_employee', employeeId: button.dataset.toggleEmployee, active });
    await finishMutation(active ? L('员工账号已启用', 'Cuenta reactivada') : L('员工账号已停用', 'Cuenta desactivada'));
  } catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function deleteEmployee(button) {
  const employee = state.data.employees.find((item) => item.user_id === button.dataset.deleteEmployee);
  if (!employee) { toast(errorText('EMPLOYEE_NOT_FOUND'), true); return; }
  const enteredName = prompt(L(
    `仅限误建且没有任何记录的账号。永久删除不可恢复。\n请输入员工姓名“${employee.full_name}”确认：`,
    `Solo para una cuenta errónea sin registros. La eliminación es irreversible.\nEscribe “${employee.full_name}” para confirmar:`,
  ));
  if (enteredName === null) return;
  if (enteredName.trim() !== employee.full_name.trim()) {
    toast(L('姓名不一致，已取消删除', 'El nombre no coincide. Eliminación cancelada'), true);
    return;
  }
  button.disabled = true;
  try {
    await adminAction({ action: 'delete_employee', employeeId: employee.user_id });
    await finishMutation(L('误建员工账号已永久删除', 'La cuenta errónea se eliminó permanentemente'));
  } catch (error) {
    toast(errorText(error), true);
  } finally {
    button.disabled = false;
  }
}

async function resetEmployeeCredential(button) {
  const type = button.dataset.reset;
  const value = prompt(type === 'pin' ? L('输入新的6位PIN', 'Nuevo PIN de 6 cifras') : L('输入新的手机登录密码（至少8位）', 'Nueva contraseña móvil (mínimo 8 caracteres)'));
  if (!value) return;
  button.disabled = true;
  try { await adminAction({ action: type === 'pin' ? 'reset_pin' : 'reset_password', employeeId: button.dataset.id, [type]: value }); toast(L('已更新', 'Actualizado')); }
  catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

function bindShiftPreset(preset, start, end) {
  preset.addEventListener('change', () => {
    const selected = WEEKLY_SHIFT_PRESETS.find(([from, to]) => `${from}-${to}` === preset.value);
    if (selected) {
      [start.value, end.value] = selected;
      start.removeAttribute('aria-invalid');
      end.removeAttribute('aria-invalid');
    }
  });
  const syncPreset = () => { preset.value = weeklyShiftPresetValue(normalizeManualTime(start.value), normalizeManualTime(end.value)); };
  for (const time of [start, end]) {
    time.addEventListener('input', syncPreset);
    time.addEventListener('change', syncPreset);
  }
}

function bindWeeklyRows() {
  $$('.weekly-row').forEach((row) => {
    const checkbox = $('[data-weekly-off]', row);
    const preset = $('[data-weekly-preset]', row);
    const start = $('[data-weekly-start]', row);
    const end = $('[data-weekly-end]', row);
    checkbox.addEventListener('change', () => {
      preset.disabled = start.disabled = end.disabled = checkbox.checked;
    });
    bindShiftPreset(preset, start, end);
  });
}

function changeWeeklyEmployee(event) {
  state.scheduleEmployeeId = event.target.value;
  renderPortal();
}

function showWeeklyRoster() {
  const panel = $('#weeklyRosterPanel');
  const opener = $('#quickWeeklyRoster');
  panel.hidden = !panel.hidden;
  opener.setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) $('#weeklyRosterTitle').focus();
}

function rosterContext() {
  const month = appliedCalendarMonth('weeklyMonthPicker');
  if (!month) { toast(L('请先切换到要生成排班的月份。', 'Cambia primero al mes para el que quieres generar el horario.'), true); return null; }
  if (month < SCHEDULE_START_MONTH) { toast(errorText('INVALID_MONTH'), true); return null; }
  const employeeId = $('#weeklyEmployee').value;
  const employee = (state.data.employees || []).find((item) => item.user_id === employeeId && item.active);
  if (!employee) { toast(errorText('EMPLOYEE_NOT_ACTIVE'), true); return null; }
  return { month, employeeId, employee };
}

function rosterResultMessage(result) {
  return L(`已更新 ${result.generated} 天，保留 ${result.preserved} 天${result.unmatched ? `，${result.unmatched} 天无可复制班次，未改动` : ''}。`,
    `Días actualizados: ${result.generated}. Conservados: ${result.preserved}.${result.unmatched ? ` Sin turno para copiar: ${result.unmatched}; no se han modificado.` : ''}`);
}

async function showPreviousRoster(event) {
  if (state.profile?.role !== 'manager') return;
  const selection = rosterContext();
  if (!selection || event.currentTarget.disabled) return;
  const { month, employeeId, employee } = selection;
  const priorMonth = addDays(month + '-01', -1).slice(0, 7);
  const action = { action: 'copy_previous_month_schedule', employeeId, month };
  openEditDialog(L('按上月模板生成整月', 'Generar desde el mes anterior'), `<form id="copyRosterForm" class="stack-form">
    <p><b>${escapeHTML(employee.full_name)}</b> · <b>${priorMonth} → ${month}</b></p>
    <p>${L('按相同星期和次序复制班次、店铺和常规休息，例如上月第一个星期一对应本月第一个星期一。不会复制上月的请假或缺勤。', 'Se copian los turnos, tiendas y descansos habituales según el mismo día de la semana y su orden, por ejemplo del primer lunes al primer lunes. No se copian permisos ni ausencias del mes anterior.')}</p>
    <p>${L('确认后会覆盖可匹配日期的常规排班，保留本月已登记的假期、缺勤和已批准的休息日。', 'Al confirmar se sustituye el horario ordinario de las fechas que coincidan. Se conservan las vacaciones, bajas, ausencias y días libres aprobados de este mes.')}</p>
    <p class="save-status" data-copy-roster-status role="status">${L('正在检查上月排班…', 'Consultando el horario del mes anterior…')}</p>
    <button class="primary-btn" type="submit" disabled>${L('确认生成', 'Confirmar y generar')}</button></form>`);
  const form = $('#copyRosterForm');
  const submit = $('button[type="submit"]', form);
  const status = $('[data-copy-roster-status]', form);
  try {
    const preview = await adminAction({ ...action, preview: true });
    if (!form.isConnected) return;
    status.textContent = preview.generated
      ? L(`将更新 ${preview.generated} 天，保留 ${preview.preserved} 天${preview.unmatched ? `，${preview.unmatched} 天没有可复制班次，将保持原样` : ''}。`,
        `Se actualizarán ${preview.generated} días y se conservarán ${preview.preserved}.${preview.unmatched ? ` Hay ${preview.unmatched} días sin turno para copiar; no se cambiarán.` : ''}`)
      : L('没有需要更新的日期，未改动排班。', 'No hay fechas que actualizar. El horario no ha cambiado.');
    if (!preview.generated) return;
    submit.disabled = false;
    form.addEventListener('submit', async (submitEvent) => {
      submitEvent.preventDefault();
      if (form.dataset.saving === 'true') return;
      form.dataset.saving = 'true';
      submit.disabled = true;
      status.textContent = L('正在生成…', 'Generando…');
      try {
        const result = await adminAction({ ...action, preview: false });
        closeEditDialog();
        await finishMutation(rosterResultMessage(result));
      } catch (error) {
        status.textContent = errorText(error);
      } finally {
        delete form.dataset.saving;
        if (submit.isConnected) submit.disabled = false;
      }
    });
  } catch (error) {
    if (form.isConnected) status.textContent = errorText(error);
  }
}

function toggleSingleScheduleTimes(event) {
  const nonWorkDay = event.target.value !== 'work';
  $('#singleSchedulePreset').disabled = nonWorkDay;
  $('#singleScheduleStart').disabled = nonWorkDay;
  $('#singleScheduleEnd').disabled = nonWorkDay;
}

function populateSingleSchedule(date, item, employee) {
  const start = madridTimeValue(item?.starts_at, '10:00');
  const end = madridTimeValue(item?.ends_at, '17:00');
  const kind = scheduleKind(item);
  const kindField = $('#singleScheduleKind');
  kindField.value = kind;
  const store = $('#singleScheduleStore');
  store.value = item?.store_id || employee.home_store_id || store.options[0]?.value || '';
  if (!store.value && store.options.length) store.selectedIndex = 0;
  for (const [id, value] of [['singleScheduleStart', start], ['singleScheduleEnd', end]]) {
    const field = $('#' + id);
    field.value = value;
    field.removeAttribute('aria-invalid');
  }
  $('#singleSchedulePreset').value = weeklyShiftPresetValue(start, end);
  $('#singleScheduleNotes').value = item?.notes || '';
  $('#editorTitle').textContent = employee.full_name + ' · ' + dateText(date);
  $('#singleScheduleForm').dataset.loadedDate = date;
  toggleSingleScheduleTimes({ target: kindField });
}

function editSchedule(button) {
  const employee = selectedScheduleEmployee();
  const date = button.dataset.editDate;
  if (!employee || !normalizeManualDate(date)) return;
  const item = state.data.schedules.find(x => x.employee_id === employee.user_id && x.work_date === date);
  openEditDialog(`${employee.full_name} · ${dateText(date)}`, `<form id="singleScheduleForm" class="stack-form">
    <input id="singleScheduleEmployee" type="hidden" value="${escapeHTML(employee.user_id)}">
    <label>${L('日期', 'Fecha')}${manualField('date', { id: 'singleScheduleDate', value: date, required: true })}</label>
    <label>${L('当天安排','Tipo de día')}<select id="singleScheduleKind"><option value="work">${L('工作','Trabajo')}</option>${SCHEDULE_REQUEST_TYPES.map((value)=>`<option value="${value}">${requestTypeLabel(value)}</option>`).join('')}</select></label>
    <label>${L('店铺','Tienda')}<select id="singleScheduleStore">${storeOptions(item?.store_id || employee.home_store_id)}</select></label>
    <label>${L('快捷班次', 'Turno predefinido')}<select id="singleSchedulePreset">${renderWeeklyShiftOptions('', '')}</select></label>
    <div class="form-row"><label>${L('上班','Entrada')}${manualField('time', { id: 'singleScheduleStart', required: true })}</label><label>${L('下班','Salida')}${manualField('time', { id: 'singleScheduleEnd', required: true })}</label></div>
    <small class="muted">${L('可直接输入数字，例如 0945 → 09:45。','También puedes escribir solo números, por ejemplo 0945 → 09:45.')}</small>
    <label>${L('备注（可选）','Nota opcional')}<input id="singleScheduleNotes" maxlength="500"></label>
    <p class="save-status" role="status" id="scheduleSaveStatus"></p><button class="primary-btn" type="submit">${L('保存这一天','Guardar este día')}</button></form>`);
  const form = $('#singleScheduleForm');
  const dateField = $('#singleScheduleDate');
  form.addEventListener('submit', saveSingleSchedule);
  $('#singleScheduleKind').addEventListener('change', toggleSingleScheduleTimes);
  bindShiftPreset($('#singleSchedulePreset'), $('#singleScheduleStart'), $('#singleScheduleEnd'));
  populateSingleSchedule(date, item, employee);
  bindDateTarget(dateField, async () => {
    const status = $('#scheduleSaveStatus');
    const submit = $('button[type="submit"]', form);
    const editable = ['#singleScheduleKind', '#singleScheduleStore', '#singleScheduleNotes'].map((selector) => $(selector));
    const times = ['#singleSchedulePreset', '#singleScheduleStart', '#singleScheduleEnd'].map((selector) => $(selector));
    const ready = () => {
      editable.forEach((field) => { field.disabled = false; });
      toggleSingleScheduleTimes({ target: editable[0] });
      submit.disabled = false;
    };
    const sequence = Number(form.dataset.dateRequest || 0) + 1;
    form.dataset.dateRequest = String(sequence);
    try {
      const target = readManualField(dateField);
      if (target === form.dataset.loadedDate) {
        ready();
        status.textContent = '';
        return;
      }
      [...editable, ...times, submit].forEach((field) => { field.disabled = true; });
      status.textContent = L('正在加载这一天的排班…', 'Cargando el turno de ese día…');
      const result = await client.from('schedules').select('*').eq('employee_id', employee.user_id).eq('work_date', target)
        .abortSignal(AbortSignal.timeout(8000)).maybeSingle();
      if (!form.isConnected || form.dataset.dateRequest !== String(sequence) || normalizeManualDate(dateField.value) !== target) return;
      if (result.error) throw result.error;
      populateSingleSchedule(target, result.data, employee);
      status.textContent = result.data ? '' : L('这一天还未排班。', 'No hay turno para ese día.');
      ready();
    } catch (error) {
      if (!form.isConnected || form.dataset.dateRequest !== String(sequence)) return;
      // Permit retrying the date via Enter after a failed lookup.
      submit.disabled = true;
      status.textContent = errorText(error);
    }
  });
}

async function saveMonthlySchedule(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const selection = rosterContext();
  if (!selection || button.disabled) return;
  const { month, employeeId, employee } = selection;
  let pattern;
  try {
    pattern = $$('.weekly-row').map((row) => {
      const dayOff = $('[data-weekly-off]', row).checked;
      return {
        dayOff,
        storeId: $('[data-weekly-store]', row).value,
        start: dayOff ? (normalizeManualTime($('[data-weekly-start]', row).value) || '10:00') : readManualField($('[data-weekly-start]', row)),
        end: dayOff ? (normalizeManualTime($('[data-weekly-end]', row).value) || '17:00') : readManualField($('[data-weekly-end]', row)),
      };
    });
  } catch (error) { toast(errorText(error), true); return; }
  if (pattern.length !== 7 || pattern.every((item) => item.dayOff) || pattern.some((item) => !item.storeId || (!item.dayOff && (!item.start || !item.end || item.end <= item.start)))) {
    toast(errorText('INVALID_WEEK_PATTERN'), true);
    return;
  }
  const monthLabel = new Intl.DateTimeFormat(state.lang === 'zh' ? 'zh-CN' : 'es-ES', { year: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${month}-01T12:00:00Z`));
  if (!confirm(L(
    `将按这份周模板更新 ${employee?.full_name || ''} ${monthLabel} 的常规排班；已登记的年假、病假和缺勤，以及已批准的休息日会保留。确定继续？`,
    `Se actualizará el horario ordinario de ${employee?.full_name || ''} para ${monthLabel}; se conservarán las vacaciones, bajas y ausencias registradas y los días libres aprobados. ¿Continuar?`,
  ))) return;
  if (button.disabled) return;
  button.disabled = true;
  try {
    const result = await adminAction({ action: 'publish_month_schedule', employeeId, month, pattern, notes: $('#weeklyNotes').value });
    await finishMutation(rosterResultMessage(result));
  } catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function saveSingleSchedule(event) {
  event.preventDefault();
  const form = event.currentTarget;
  if ($('button[type="submit"]', form).disabled) return;
  const kind = $('#singleScheduleKind').value;
  let date, startsAt = null, endsAt = null;
  try {
    date = readManualField($('#singleScheduleDate'));
    if (form.dataset.loadedDate !== date) {
      $('#scheduleSaveStatus').textContent = L('请先载入该日期的排班。', 'Carga primero el turno de esa fecha.');
      return;
    }
    if (kind === 'work') {
      const start = readManualField($('#singleScheduleStart'));
      const end = readManualField($('#singleScheduleEnd'));
      if (end <= start) throw new Error('INVALID_SCHEDULE_TIME');
      startsAt = editedMadridTime(date, start);
      endsAt = editedMadridTime(date, end);
    }
  } catch (error) { $('#scheduleSaveStatus').textContent = errorText(error); return; }
  await editorSave(form,'#scheduleSaveStatus',{
    action:'upsert_schedule',employeeId:$('#singleScheduleEmployee').value,storeId:$('#singleScheduleStore').value,workDate:date,
    scheduleKind:kind,dayOff:kind !== 'work',startsAt,endsAt,notes:$('#singleScheduleNotes').value,
  },L('当天排班已保存','Horario del día guardado'));
}

async function reviewRequest(button) {
  const request = (state.data.requests || []).find((item) => item.id === button.dataset.id);
  if (state.profile?.role !== 'manager' || request?.status !== 'pending') return;
  const approval = button.dataset.review === 'approved';
  const punch = requestedPunchEvent(request);
  const automaticPunch = punch && request.related_time;
  const automaticSchedule = SCHEDULE_REQUEST_TYPES.includes(request.request_type);
  const details = [request.profiles?.full_name, dateText(request.request_date), requestTypeLabel(request.request_type), punch && eventLabel(punch), request.related_time?.slice(0, 5)].filter(Boolean).join(' · ');
  const message = !approval ? L('拒绝不会更改排班或打卡记录。', 'Rechazar no modifica el horario ni los fichajes.')
    : automaticPunch ? L('批准后会自动补上这笔打卡，不覆盖原始记录。', 'Al aprobar, se añadirá el fichaje sin sobrescribir los registros originales.')
      : automaticSchedule ? L('批准后只会更改该员工当天的排班。', 'Al aprobar, solo se cambiará el turno de esta persona en la fecha indicada.')
        : request.request_type === 'missed_punch' ? L('此申请缺少打卡项目或时间，批准后需要手动补卡。', 'Faltan datos del fichaje. Habrá que corregirlo manualmente tras aprobar.') : '';
  openEditDialog(approval ? L('确认批准', 'Confirmar aprobación') : L('确认拒绝', 'Confirmar rechazo'), `<form id="reviewRequestForm" class="stack-form">
    <p><b>${escapeHTML(details)}</b></p>${message ? `<p>${message}</p>` : ''}
    <label>${approval ? L('批准备注（可选）', 'Nota de aprobación (opcional)') : L('拒绝原因', 'Motivo del rechazo')}<textarea name="note" maxlength="1000" rows="3" ${approval ? '' : 'required'}></textarea></label>
    <p class="save-status" data-review-status role="status"></p><button class="${approval ? 'primary-btn' : 'danger-btn'}" type="submit">${approval ? L('确认批准', 'Aprobar') : L('确认拒绝', 'Rechazar')}</button></form>`);
  $('#reviewRequestForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = $('button[type="submit"]', form);
    const status = $('[data-review-status]', form);
    const note = form.elements.note.value.trim();
    if (form.dataset.saving === 'true') return;
    if (!approval && !note) {
      status.textContent = L('请填写拒绝原因。', 'Indica el motivo del rechazo.');
      return;
    }
    form.dataset.saving = 'true';
    submit.disabled = true;
    status.textContent = L('正在保存…', 'Guardando…');
    try {
      const result = await adminAction({ action: 'review_request', requestId: request.id, status: approval ? 'approved' : 'rejected', note });
      closeEditDialog();
      if (approval && request.request_type === 'missed_punch' && !result.automatic) {
        await finishMutation(L('申请已批准，请核实并手动保存补卡。', 'Solicitud aprobada; verifica y guarda el fichaje manualmente.'));
        openCorrectionDialog(request.employee_id, request.request_date);
      } else {
        const message = result.automatic && approval
          ? (automaticSchedule ? L('已批准，当天排班已更新。', 'Aprobada; horario de ese día actualizado.') : L('已批准，考勤已更新。', 'Aprobada; registro de fichajes actualizado.'))
          : L('申请状态已更新', 'Solicitud actualizada');
        await finishMutation(message);
      }
    } catch (error) {
      status.textContent = errorText(error);
    } finally {
      delete form.dataset.saving;
      if (submit.isConnected) submit.disabled = false;
    }
  });
}

async function grantGps(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  let validFrom, validUntil;
  try {
    validFrom = editedMadridTime(readManualField($('#gpsFromDate')), readManualField($('#gpsFromTime')));
    validUntil = editedMadridTime(readManualField($('#gpsUntilDate')), readManualField($('#gpsUntilTime')));
    if (validUntil <= validFrom) throw new Error('INVALID_TIME_RANGE');
  } catch (error) { toast(errorText(error), true); return; }
  const allowedEvents = [...$('#gpsEvents').selectedOptions].map((option) => option.value);
  if (!allowedEvents.length) { toast(errorText('NO_ALLOWED_EVENTS'), true); return; }
  if (button.disabled) return;
  button.disabled = true;
  try {
    await adminAction({ action: 'grant_gps', employeeId: $('#gpsEmployee').value, storeId: $('#gpsStore').value, validFrom, validUntil, allowedEvents, reason: $('#gpsReason').value });
    await finishMutation(L('GPS临时授权已创建', 'Autorización GPS creada'));
  } catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function revokeGps(button) {
  if (!confirm(L('确定撤销此GPS授权？', '¿Revocar esta autorización GPS?'))) return;
  button.disabled = true;
  try {
    await adminAction({ action: 'revoke_gps', permissionId: button.dataset.revokeGps });
    await finishMutation(L('GPS授权已撤销', 'Autorización GPS revocada'));
  }
  catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function saveStore(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  if (button.disabled) return;
  button.disabled = true;
  try {
    const radiusM = gpsRadiusFromDiameter(form.elements.diameter.valueAsNumber);
    await adminAction({ action: 'update_store', storeId: form.dataset.storeId, address: form.elements.address.value, latitude: form.elements.latitude.valueAsNumber, longitude: form.elements.longitude.valueAsNumber, radiusM });
    await finishMutation(L('店铺GPS已保存', 'GPS de tienda guardado'));
  } catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function toggleKiosk(button) {
  const active = button.dataset.active === 'true';
  if (!confirm(active ? L('确定启用这台电脑？', '¿Activar este ordenador?') : L('停用后此电脑将无法打卡，确定继续？', 'Este ordenador dejará de fichar. ¿Continuar?'))) return;
  button.disabled = true;
  try {
    await adminAction({ action: 'set_kiosk_active', deviceId: button.dataset.toggleKiosk, active });
    await finishMutation(active ? L('店铺电脑已启用', 'Ordenador activado') : L('店铺电脑已停用', 'Ordenador desactivado'));
  }
  catch (error) { toast(errorText(error), true); }
  finally { button.disabled = false; }
}

async function viewAttendancePhoto(button) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    const result = await adminAction({ action: 'attendance_photo', eventId: button.dataset.viewPhoto });
    const event = [...(state.data.events || []), ...(state.data.photoEvents || [])]
      .find((item) => item.id === button.dataset.viewPhoto);
    if (!event) throw new Error('RECORD_NOT_FOUND');
    const employeeName = event.profiles?.full_name || '';
    const modalRoot = $('#modalRoot');
    modalRoot.innerHTML = `<section class="modal photo-modal" role="dialog" aria-modal="true" aria-labelledby="photoTitle">
      <div class="modal-head"><div><p class="eyebrow">ATTENDANCE PHOTO</p><h2 id="photoTitle">${escapeHTML(employeeName)} · ${eventLabel(event.event_type)}</h2></div><button class="close-btn" id="closePhoto" type="button" aria-label="${L('关闭', 'Cerrar')}">×</button></div>
      <p>${madridDisplay(new Date(event.occurred_at), true)} · ${escapeHTML(event.stores?.name || '')}</p>
      <img class="attendance-photo" src="${escapeHTML(result.signedUrl)}" alt="${L('员工现场打卡照片', 'Foto del fichaje del empleado')}">
      <p class="muted">${L('照片链接仅短时间有效；照片在打卡30天后自动删除。', 'El enlace solo es válido durante un tiempo breve; la foto se elimina 30 días después del fichaje.')}</p>
    </section>`;
    const close = () => { modalRoot.innerHTML = ''; modalRoot.onclick = null; };
    $('#closePhoto')?.addEventListener('click', close);
    modalRoot.onclick = (clickEvent) => { if (clickEvent.target === modalRoot) close(); };
  } catch (error) {
    toast(errorText(error), true);
  } finally {
    button.disabled = false;
  }
}


let correctionLoadSequence = 0;
async function loadCorrectionRecord() {
  const form = $('#correctionForm');
  if (!form) return;
  const employeeId = $('#correctionEmployee').value;
  const sequence = ++correctionLoadSequence;
  const status = $('#correctionLoadStatus');
  const submit = form.querySelector('button[type="submit"]');
  const dateField = $('#correctionDate');
  submit.disabled = true;
  delete form.dataset.loadedDate;
  delete form.dataset.loadedEmployee;
  delete form.dataset.loadedStore;
  let workDate;
  try { workDate = readManualField(dateField); }
  catch (error) { status.textContent = errorText(error); return; }
  if (!employeeId) return;
  const fields = ['correctionClockIn', 'correctionBreakStart', 'correctionBreakEnd', 'correctionClockOut'];
  fields.forEach((id) => { $('#' + id).value = ''; $('#' + id).disabled = true; });
  $('#correctionReason').value = '';
  status.textContent = L('正在载入最新记录…', 'Cargando registro actual…');
  try {
    const query = (table, columns) => client.from(table).select(columns).eq('employee_id', employeeId).eq('work_date', workDate).abortSignal(AbortSignal.timeout(8000)).maybeSingle();
    const [result, scheduleResult] = await Promise.all([query('attendance_daily', '*'), query('schedules', 'store_id, schedule_kind, is_day_off, notes')]);
    if (sequence !== correctionLoadSequence || !form.isConnected || normalizeManualDate(dateField.value) !== workDate) return;
    if (result.error || scheduleResult.error) throw result.error || scheduleResult.error;
    const record = result.data;
    const schedule = scheduleResult.data;
    const existingKind = isSickLeaveRecord(record)
      ? 'sick_leave'
      : record?.correction_kind === 'absence'
        ? 'absence'
        : SCHEDULE_REQUEST_TYPES.includes(scheduleKind(schedule))
          ? scheduleKind(schedule)
          : 'attendance';
    $('#correctionKind').value = existingKind;
    toggleCorrectionFields();
    ['clock_in', 'break_start', 'break_end', 'clock_out'].forEach((key, index) => {
      $('#' + fields[index]).value = record?.[key] ? new Intl.DateTimeFormat('en-GB', {
        timeZone: MADRID_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(new Date(record[key])) : '';
    });
    $('#correctionReason').value = visibleCorrectionReason(record) || schedule?.notes || correctionDefaultReason(existingKind);
    $('#correctionReason').dataset.autoReason = $('#correctionReason').value;
    form.dataset.loadedDate = workDate;
    form.dataset.loadedEmployee = employeeId;
    form.dataset.loadedStore = schedule?.store_id || '';
    status.textContent = record
      ? L('已载入当前生效记录，可再次修改并填写本次原因。', 'Registro vigente cargado. Puedes corregirlo de nuevo indicando el motivo.')
      : L('当天暂无记录，可填写补卡时间。', 'No hay registro para este día. Puedes añadirlo.');
    $('#modalRoot').dataset.dirty = 'false';
    submit.disabled = false;
  } catch (error) {
    if (sequence !== correctionLoadSequence || !form.isConnected) return;
    status.textContent = L('载入失败，请点击「重新载入」重试。', 'Error al cargar. Pulsa «Recargar» para reintentar.');
    toast(errorText(error), true);
  }
}

function toggleCorrectionFields() {
  const kind = $('#correctionKind');
  const fields = $('#correctionTimeFields');
  if (!kind || !fields) return;
  const nonAttendance = kind.value !== 'attendance';
  fields.hidden = nonAttendance;
  fields.querySelectorAll('input').forEach((input) => {
    input.disabled = nonAttendance;
    if (nonAttendance) input.value = '';
  });
  const reason = $('#correctionReason');
  if (reason && (!reason.value.trim() || reason.value === reason.dataset.autoReason)) {
    reason.value = correctionDefaultReason(kind.value);
    reason.dataset.autoReason = reason.value;
  }
}

async function saveCorrection(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const correctionKind = $('#correctionKind').value;
  const employeeId = $('#correctionEmployee').value;
  const reason = $('#correctionReason').value.trim() || correctionDefaultReason(correctionKind);
  if (button.disabled) return;
  let date, clockIn = null, breakStart = null, breakEnd = null, clockOut = null;
  try {
    date = readManualField($('#correctionDate'));
    if (form.dataset.loadedDate !== date || form.dataset.loadedEmployee !== employeeId) {
      $('#correctionSaveStatus').textContent = L('请先载入该员工当天的记录。', 'Carga primero el registro de esa fecha para el empleado.');
      return;
    }
    if (correctionKind === 'attendance') {
      const times = ['#correctionClockIn', '#correctionBreakStart', '#correctionBreakEnd', '#correctionClockOut'].map((selector) => readManualField($(selector)));
      const supplied = times.filter(Boolean);
      if (!supplied.length) throw new Error('INVALID_CORRECTION');
      if (supplied.some((time, index) => index > 0 && time <= supplied[index - 1])) throw new Error('INVALID_TIME_RANGE');
      [clockIn, breakStart, breakEnd, clockOut] = times.map((time) => time ? editedMadridTime(date, time) : null);
    }
  } catch (error) { $('#correctionSaveStatus').textContent = errorText(error); return; }
  if (['annual_leave', 'day_off'].includes(correctionKind)) {
    const employee = (state.data.employees || []).find((item) => item.user_id === employeeId);
    const storeId = form.dataset.loadedStore || employee?.home_store_id || state.data.stores?.find((item) => item.active !== false)?.id;
    if (!storeId) { toast(L('请先为员工设置所属店铺', 'Asigna primero una tienda al empleado'), true); return; }
    await editorSave(form,'#correctionSaveStatus',{
      action:'upsert_schedule', employeeId, storeId, workDate:date,
      scheduleKind:correctionKind, dayOff:true, startsAt:null, endsAt:null, notes:reason,
    }, correctionKind === 'annual_leave' ? L('已标记为年假','Marcado como vacaciones') : L('已标记为休息','Marcado como descanso'));
    return;
  }
  const backendCorrectionKind = correctionKind === 'sick_leave' ? 'absence' : correctionKind;
  await editorSave(form,'#correctionSaveStatus',{
    action:'correct_attendance',correctionKind:backendCorrectionKind,employeeId,workDate:date,
    clockIn, breakStart, breakEnd, clockOut,
    reason:correctionKind === 'sick_leave' ? `${SICK_LEAVE_MARKER} ${reason}` : reason,
  },L('考勤修改已保存','Corrección guardada'));
}

function csvCell(value) { return `"${String(value ?? '').replaceAll('"', '""')}"`; }
function exportCsv() {
  const month = appliedCalendarMonth('reportMonthPicker');
  if (!month) { toast(L('请先切换到要下载的月份。', 'Cambia primero al mes que quieres descargar.'), true); return; }
  const header = ['employee_no', 'employee', 'date', 'store', 'clock_in_effective', 'scheduled_start', 'counted_start', 'break_start', 'break_end', 'clock_out', 'effective_work', 'break_duration', 'record_kind', 'corrected', 'correction_reason'];
  const rows = filteredAttendance().map((item) => {
    const schedule = attendanceSchedule(item);
    const status = attendanceStatus(item);
    return [item.employee_no, item.employee_name, item.work_date, item.store_name, timeText(item.clock_in), timeText(schedule?.starts_at), timeText(countedStart(item, schedule)), timeText(item.break_start), timeText(item.break_end), timeText(item.clock_out), status.zeroHours ? '0h 00m' : shiftDurationText(item, schedule), status.zeroHours ? '0m' : breakDurationText(item), status.label, item.corrected ? 'YES' : 'NO', visibleCorrectionReason(item)];
  });
  const csv = '\uFEFF' + [header, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = `HOLA_SEVILLA_attendance_${month}.csv`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function durationMinutes(startValue, endValue) {
  if (!startValue || !endValue) return null;
  const start = new Date(startValue);
  const end = new Date(endValue);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return null;
  return Math.round((end - start) / 60_000);
}

function reportDuration(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return '—';
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

function reportDateText(dateString) {
  const date = new Date(`${dateString}T12:00:00Z`);
  return new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: '2-digit' }).format(date);
}

function monthlyReportRow(date, schedule, attendance) {
  const kind = scheduleKind(schedule);
  const absCorrection = attendance?.correction_kind === 'absence';
  const absence = absCorrection || kind === 'absence';
  const sickLeave = isSickLeaveRecord(attendance) || kind === 'sick_leave';
  const hasPunch = Boolean(attendance && (attendance.clock_in || attendance.break_start || attendance.break_end || attendance.clock_out));
  const dayOff = kind === 'day_off';
  const annualLeave = kind === 'annual_leave';
  const zeroHours = absCorrection || (!hasPunch && (absence || sickLeave));
  const rawPresenceMinutes = durationMinutes(attendance?.clock_in, attendance?.clock_out);
  const countedClockIn = countedStart(attendance, schedule);
  const presenceMinutes = durationMinutes(countedClockIn, attendance?.clock_out);
  const hasBreakStart = Boolean(attendance?.break_start);
  const hasBreakEnd = Boolean(attendance?.break_end);
  const hasCompleteBreak = hasBreakStart && hasBreakEnd;
  const rawBreakMinutes = durationMinutes(attendance?.break_start, attendance?.break_end);
  const breakPairValid = hasBreakStart === hasBreakEnd;
  const sequenceValid = rawPresenceMinutes !== null && presenceMinutes !== null && breakPairValid
    && (!hasCompleteBreak || (rawBreakMinutes !== null
      && new Date(attendance.clock_in) <= new Date(attendance.break_start)
      && new Date(attendance.break_end) <= new Date(attendance.clock_out)
      && rawBreakMinutes <= rawPresenceMinutes));
  const effectiveBreakStart = sequenceValid && hasCompleteBreak && new Date(attendance.break_start) < countedClockIn
    ? countedClockIn
    : new Date(attendance?.break_start);
  const breakMinutes = sequenceValid && hasCompleteBreak
    ? Math.max(0, durationMinutes(effectiveBreakStart, attendance.break_end) ?? 0)
    : sequenceValid ? 0 : null;
  const effectiveMinutes = sequenceValid ? presenceMinutes - breakMinutes : null;
  const earlyArrivalMinutes = schedule?.starts_at && attendance?.clock_in
    ? durationMinutes(attendance.clock_in, schedule.starts_at)
    : null;
  const issues = [];
  let hasIncident = false;

  if (sickLeave) {
    const reason = visibleCorrectionReason(attendance);
    issues.push(`病假 / Baja médica${reason ? `：${reason}` : ''}`);
  } else if (annualLeave && !hasPunch) {
    issues.push('年假 / Vacaciones');
  } else if (dayOff && !hasPunch) {
    issues.push('休息 / Libre');
  } else if (absence) {
    const reason = visibleCorrectionReason(attendance);
    issues.push(`缺勤 / Ausencia${reason ? `：${reason}` : ''}`);
    hasIncident = true;
  } else {
    if (!schedule) { issues.push('无排班 / Sin horario'); hasIncident = true; }
    if (annualLeave && hasPunch) { issues.push('年假期间有打卡 / Fichaje durante vacaciones'); hasIncident = true; }
    else if (dayOff && hasPunch) { issues.push('休息日有打卡 / Fichaje en día libre'); hasIncident = true; }
    if (!hasPunch) {
      issues.push('未打卡 / Sin fichajes');
      hasIncident = true;
    } else {
      const missing = [
        ['clock_in', '上班 / entrada'],
        ['clock_out', '下班 / salida'],
      ].filter(([field]) => !attendance?.[field]).map(([, label]) => label);
      if (missing.length) { issues.push(`缺少 ${missing.join('、')}`); hasIncident = true; }
      if (!breakPairValid) { issues.push('午休记录不完整 / Pausa incompleta'); hasIncident = true; }
      else if (!sequenceValid) { issues.push('时间顺序异常 / Orden incorrecto'); hasIncident = true; }
      else if (!hasCompleteBreak) issues.push('未午休 / Sin pausa');

      const late = schedule?.starts_at && attendance?.clock_in ? durationMinutes(schedule.starts_at, attendance.clock_in) : null;
      const early = schedule?.ends_at && attendance?.clock_out ? durationMinutes(attendance.clock_out, schedule.ends_at) : null;
      if (!attendance?.corrected && earlyArrivalMinutes > 0) issues.push(`提前打卡 / Entrada anticipada ${earlyArrivalMinutes}m`);
      if (late > 0) { issues.push(`迟到 / Retraso ${late}m`); hasIncident = true; }
      if (early > 0) { issues.push(`早退 / Salida anticipada ${early}m`); hasIncident = true; }
      if (attendance?.corrected) {
        const reason = visibleCorrectionReason(attendance);
        issues.push(`已修正 / Corregido${reason ? `：${reason}` : ''}`);
      }
    }
  }

  return {
    date,
    store: attendance?.store_name || (annualLeave ? '—' : schedule?.stores?.name) || '—',
    clockIn: timeText(attendance?.clock_in),
    breakStart: timeText(attendance?.break_start),
    breakEnd: timeText(attendance?.break_end),
    clockOut: timeText(attendance?.clock_out),
    presenceMinutes: zeroHours ? 0 : presenceMinutes,
    breakMinutes: zeroHours ? 0 : sequenceValid ? breakMinutes : null,
    effectiveMinutes: zeroHours ? 0 : effectiveMinutes,
    note: issues.join('；') || '正常 / Correcto',
    hasIncident,
    annualLeave,
    absence: absence || sickLeave,
  };
}

function monthlyReportHtml(employee, month, reportEnd, schedules, attendance) {
  const ownSchedules = schedules.filter((item) => item.employee_id === employee.user_id);
  const ownAttendance = attendance.filter((item) => item.employee_id === employee.user_id);
  const scheduleByDate = new Map(ownSchedules.map((item) => [item.work_date, item]));
  const attendanceByDate = new Map(ownAttendance.map((item) => [item.work_date, item]));
  const dates = [...new Set([...scheduleByDate.keys(), ...attendanceByDate.keys()])].filter((date) => date <= reportEnd).sort();
  const rows = dates.map((date) => monthlyReportRow(date, scheduleByDate.get(date), attendanceByDate.get(date)));
  const presenceTotal = rows.reduce((sum, row) => sum + (row.presenceMinutes ?? 0), 0);
  const breakTotal = rows.reduce((sum, row) => sum + (row.breakMinutes ?? 0), 0);
  const effectiveTotal = rows.reduce((sum, row) => sum + (row.effectiveMinutes ?? 0), 0);
  const completeDays = rows.filter((row) => !row.absence && row.effectiveMinutes !== null).length;
  const annualLeaveDays = rows.filter((row) => row.annualLeave).length;
  const monthLabel = new Intl.DateTimeFormat('es-ES', { timeZone: 'UTC', year: 'numeric', month: 'long' }).format(new Date(`${month}-15T12:00:00Z`));
  const rowHtml = rows.length ? rows.map((row) => `<tr><td>${escapeHTML(reportDateText(row.date))}</td><td>${escapeHTML(row.store)}</td><td>${row.clockIn}</td><td>${row.breakStart}</td><td>${row.breakEnd}</td><td>${row.clockOut}</td><td>${reportDuration(row.presenceMinutes)}</td><td>${reportDuration(row.breakMinutes)}</td><td>${reportDuration(row.effectiveMinutes)}</td></tr>`).join('') : `<tr><td colspan="9">本月没有已发布排班或考勤记录 / No hay horarios ni fichajes publicados</td></tr>`;

  return `<article class="monthly-report-sheet">
    <header class="report-header"><div><b>HOLA!SEVILLA</b><small>NOVAKEEPS S.L.</small></div><div><h1>Registro mensual de jornada</h1><p>月度工时签字表 · ${escapeHTML(monthLabel)}</p></div></header>
    <div class="report-meta"><span><b>Empleado / 姓名：</b>${escapeHTML(employee.full_name)}</span><span><b>NIF：</b>${escapeHTML(employee.nif || '—')}</span><span><b>Periodo / 统计截止：</b>${escapeHTML(month)}-01 — ${escapeHTML(reportEnd)}</span></div>
    <table class="report-table"><thead><tr><th>Fecha<br><small>日期</small></th><th>Tienda<br><small>店铺</small></th><th>Entrada real<br><small>实际打卡</small></th><th>Inicio pausa<br><small>午休开始</small></th><th>Fin pausa<br><small>午休结束</small></th><th>Salida<br><small>下班</small></th><th>Presencia computada<br><small>计时跨度</small></th><th>Pausa<br><small>午休</small></th><th>Horas efectivas<br><small>有效工时</small></th></tr></thead><tbody>${rowHtml}</tbody></table>
    <div class="report-totals"><span><small>Días completos / 完整天数</small><b>${completeDays}</b></span><span><small>Vacaciones / 年假</small><b>${annualLeaveDays}</b></span><span><small>Presencia computada / 计时跨度</small><b>${reportDuration(presenceTotal)}</b></span><span><small>Pausas / 午休合计</small><b>${reportDuration(breakTotal)}</b></span><span><small>Horas efectivas / 有效工时</small><b>${reportDuration(effectiveTotal)}</b></span></div>
    <p class="report-note">La entrada se registra a la hora real del fichaje y las horas efectivas empiezan desde ese momento. Si hay una pausa completa, se descuenta desde el inicio hasta el fin de la pausa; una pausa incompleta debe corregirse.<br>上班时间按实际打卡时间记录，有效工时从实际上班打卡时间开始计算。完整休息按“休息开始—休息结束”扣除，休息记录不完整时必须先修正。</p>
    <div class="report-signatures"><div><span>Firma del trabajador / 员工签字</span><i></i><small>Fecha / 日期：________________</small></div><div><span>Firma de la empresa / 公司签字</span><i></i><small>Fecha / 日期：________________</small></div></div>
    <footer>El trabajador confirma la recepción y revisión de este registro, sin renunciar a comunicar discrepancias. / 员工签字表示已收到并核对本表，如有差异仍可书面提出。</footer>
  </article>`;
}

async function generateMonthlyReports(event, allEmployees) {
  event.preventDefault();
  const month = appliedCalendarMonth('reportMonthPicker');
  const selectedEmployeeId = $('#reportEmployee')?.value;
  if (!month) { toast(L('请先切换到要打印的月份。', 'Cambia primero al mes que quieres imprimir.'), true); return; }
  if (!allEmployees && !selectedEmployeeId) return;
  const buttons = [$('#previewEmployeeReport'), $('#previewAllReports')].filter(Boolean);
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const monthStart = `${month}-01`;
    const reportEnd = month === madridDate().slice(0, 7) ? madridDate() : monthLastDate(month);
    const [schedulesResult, attendanceResult] = await Promise.all([
      client.from('schedules').select('*, stores(name)').gte('work_date', monthStart).lte('work_date', reportEnd).eq('published', true).order('work_date'),
      client.from('attendance_daily').select('*').gte('work_date', monthStart).lte('work_date', reportEnd).order('work_date'),
    ]);
    assertQueryResults([schedulesResult, attendanceResult]);
    const schedules = schedulesResult.data || [];
    const attendance = attendanceResult.data || [];
    const relevantIds = new Set([...schedules, ...attendance].map((item) => item.employee_id));
    const employees = allEmployees
      ? state.data.employees.filter((employee) => relevantIds.has(employee.user_id))
      : state.data.employees.filter((employee) => employee.user_id === selectedEmployeeId);
    if (!employees.length) { toast(L('该月份没有可生成的员工记录', 'No hay registros de empleados para ese mes'), true); return; }
    const printArea = employees.map((employee) => monthlyReportHtml(employee, month, reportEnd, schedules, attendance)).join('');
    const modalRoot = $('#modalRoot');
    modalRoot.innerHTML = `<section class="modal report-preview"><div class="modal-head"><div><p class="eyebrow">PRINT PREVIEW</p><h2>${L('月度工时签字表', 'Registro mensual para firma')} · ${employees.length}${L('人', ' empleados')}</h2></div><button class="close-btn" id="closeReport" type="button">×</button></div><div class="form-actions report-preview-actions"><button class="primary-btn" id="printReports" type="button">${L('打印／保存PDF', 'Imprimir / Guardar PDF')}</button><span class="muted">${L('打印设置选择A4横向；每位员工自动分页。', 'Selecciona A4 horizontal; cada empleado empieza en una página nueva.')}</span></div><div class="print-area" id="printArea">${printArea}</div></section>`;
    const close = () => { modalRoot.innerHTML = ''; modalRoot.onclick = null; };
    $('#closeReport')?.addEventListener('click', close);
    $('#printReports')?.addEventListener('click', () => window.print());
    modalRoot.onclick = (clickEvent) => { if (clickEvent.target === modalRoot) close(); };
  } catch (error) {
    toast(errorText(error), true);
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

function renderCurrent() {
  if (!configured) renderConfigurationError();
  else if (state.profile) renderPortal();
  else if (document.querySelector('.kiosk-shell')) renderKiosk();
  else renderAuth();
}

async function initialize() {
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'es';
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register(`./sw.js?v=${BUILD_VERSION}`).then((registration) => registration.update()).catch(() => {});
  }
  if (!configured) { renderConfigurationError(); return; }
  try {
    const { data, error } = await withTimeout(client.auth.getSession());
    if (error) throw error;
    if (data.session?.user) {
      const profile = await loadProfile(data.session.user.id);
      if (profile?.active) {
        state.session = data.session;
        state.profile = profile;
        await withTimeout(loadPortalData());
        renderPortal();
      } else {
        await client.auth.signOut({ scope: 'local' }).catch(() => {});
        renderAuth();
      }
    } else {
      renderAuth();
    }
  } catch (error) {
    console.error('Startup session recovery', error);
    await client.auth.signOut({ scope: 'local' }).catch(() => {});
    state.session = null;
    state.profile = null;
    state.data = {};
    state.health = null;
    state.busy = false;
    renderAuth();
    setTimeout(() => toast(L('登录状态已失效，请重新登录', 'La sesión ha caducado. Inicia sesión de nuevo.'), true), 0);
  }
  client.auth.onAuthStateChange((event) => {
    if (event === 'SIGNED_OUT') { state.session = null; state.profile = null; state.data = {}; state.health = null; state.busy = false; state.employeeAttendanceMonth = null; state.employeeScheduleMonth = null; }
  });
}

setInterval(() => {
  const kioskClock = $('#kioskTime'); if (kioskClock) kioskClock.textContent = timeText(new Date());
  const portalClock = $('#portalClock'); if (portalClock) portalClock.textContent = timeText(new Date());
}, 1000);

setInterval(() => {
  if (document.hidden || !state.profile || state.profile.role !== 'manager' || state.view !== 'home' || portalReloadPromise) return;
  reloadPortal().catch((error) => console.warn('Live overview refresh failed:', error));
}, 15_000);

document.addEventListener('visibilitychange', () => {
  const role = state.profile?.role;
  if (document.hidden || state.busy || portalReloadPromise || $('#modalRoot')?.firstElementChild) return;
  if (role === 'manager' && state.view !== 'home') return;
  if (role === 'employee' && !['home', 'my-schedule', 'records'].includes(state.view)) return;
  if (!role || document.activeElement?.closest('.calendar-month-picker')) return;
  reloadPortal().catch((error) => console.warn('Portal resume refresh failed:', error));
});

initialize().catch((error) => {
  console.error('Application startup failed', error);
  app.innerHTML = `<main class="setup-page"><section class="setup-card"><h1>${L('应用启动失败', 'No se pudo iniciar')}</h1><p>${escapeHTML(errorText(error))}</p><button class="primary-btn" id="startupRetry" type="button">${L('重新载入', 'Volver a cargar')}</button></section></main>`;
  $('#startupRetry')?.addEventListener('click', () => location.reload());
});

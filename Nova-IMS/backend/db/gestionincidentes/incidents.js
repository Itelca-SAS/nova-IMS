const { pool } = require('../../config/db');
const {
  mapStatusToGi,
  mapStatusFromGi,
  mapPriorityToGi,
  mapPriorityFromGi,
  normalizeAgencyCode,
  PERSON_ROLE_TO_GI,
  locationChannelToGi,
  locationChannelFromGi,
} = require('./maps');
const { resolveUserContext } = require('./users');
const { requireUserAgency } = require('./agencyContext');
const { resolveDocumentTypeCode } = require('./documentTypes');
const {
  insertPersonComment,
  personCommentHistoryExpr,
  ensureCatalogPerson,
} = require('./people');
const { insertVehicleComment, deleteVehicleCommentsForIncident } = require('./vehicles');
const { linkLocationToIncident, syncLinkedLocationCoords } = require('./location');
const { isFinalState, requiresMedidas, isForwardStatusTransition, isTransitionAllowed, requiresComment, keepsMostAdvancedStatus } = require('./transitions');
const { hasAssignedMedidas, getGestionByIncidente } = require('./medidas');
const {
  isRiesgoOrdinario,
  requiresMedidasForGestion,
} = require('./riesgoNivel');
const HttpError = require('../../utils/HttpError');
const { logId } = require('../../utils/ids');
const giRoles = require('./roles');

const STATUS_REITERACIONES = 'Reiteraciones';
const STATUS_MEDIDAS_ASIGNADAS = 'En gestión Ponal';
const STATUS_EN_EVALUACION_CERREM = 'En gestión UNP';
const STATUS_ENVIADO_CERREM = 'En gestión UNP';
const STATUS_CERRADO = 'Cerrado';

const CLOSING_STATUSES = new Set(['Cerrado', 'Resuelto', 'Cancelado']);

function isClosingStatus(statusName) {
  return CLOSING_STATUSES.has(String(statusName || '').trim());
}

const USER_DISPLAY_NAME_SQL = `TRIM(CONCAT(
  u.Primer_Nombre, ' ',
  IFNULL(CONCAT(u.Segundo_Nombre, ' '), ''),
  u.Primer_Apellido, ' ',
  IFNULL(u.Segundo_Apellido, '')
))`;

const INCIDENT_OPERATOR_NAME_SQL = `
  COALESCE(
    (
      SELECT ${USER_DISPLAY_NAME_SQL}
      FROM auditoria_incidente ai
      JOIN usuarios u
        ON u.ID_Usuario = ai.usuarios_id
       AND UPPER(u.ID_Agencia) = UPPER(ai.Id_agencia)
      WHERE ai.incidentes_id = i.ID_incidente
      ORDER BY ai.fecha DESC, ai.id_transaccion_incidentes DESC
      LIMIT 1
    ),
    (
      SELECT NULLIF(JSON_UNQUOTE(JSON_EXTRACT(ai.detalles, '$.actorDisplayName')), 'null')
      FROM auditoria_incidente ai
      WHERE ai.incidentes_id = i.ID_incidente
      ORDER BY ai.fecha DESC, ai.id_transaccion_incidentes DESC
      LIMIT 1
    )
  )`;

const INCIDENT_LAST_ACTIVITY_SQL = `COALESCE(
  (SELECT MAX(ai.fecha) FROM auditoria_incidente ai WHERE ai.incidentes_id = i.ID_incidente),
  i.FechaHora
)`;

const AUDIT_STAMP_SQL = `CAST(SUBSTRING_INDEX(SUBSTRING_INDEX(ai.id_transaccion_incidentes, '-', 2), '-', -1) AS UNSIGNED)`;

const INCIDENT_EDIT_VERSION_SQL = `COALESCE(
  (SELECT MAX(${AUDIT_STAMP_SQL}) FROM auditoria_incidente ai WHERE ai.incidentes_id = i.ID_incidente),
  0
)`;

const INCIDENT_BASE_SELECT = `
  i.ID_incidente AS internal_id,
  i.ID_visible AS id,
  CAST(e.ID_evento AS CHAR) AS event_id,
  CONCAT('IT-', LPAD(e.ID_evento, 2, '0')) AS incident_type_id,
  e.TipoEvento AS type_name,
  pr.Prioridad AS priority,
  es.Nombre_estado AS status_raw,
  o.Nombre AS origin,
  i.ANI AS phone,
  i.ANI AS ani,
  i.Direccion AS location,
  i.id_departamento AS department_id,
  i.id_municipio AS municipality_id,
  d.nombre_departamento AS departmentName,
  m.nombre_municipio AS municipalityName,
  (i.Latitud + 0e0) AS lat,
  (i.Longitud + 0e0) AS lng,
  i.Comentario_estado AS details,
  i.IDAgencias AS agency_code,
  i.FechaHora AS created_at,
  ${INCIDENT_LAST_ACTIVITY_SQL} AS updated_at,
  ${INCIDENT_EDIT_VERSION_SQL} AS edit_version,
  (${INCIDENT_OPERATOR_NAME_SQL}) AS operator_name`;

const INCIDENT_JOINS = `
  JOIN eventos e ON e.ID_evento = i.ID_evento
  JOIN prioridades pr ON pr.ID_prioridad = i.ID_prioridad
  JOIN estadosincidentes es ON es.ID_estado = i.ID_estado
  JOIN origen o ON o.ID_Origen = i.ID_Origen
  LEFT JOIN departamentos d ON d.id_departamento = i.id_departamento
  LEFT JOIN municipios m ON m.id_municipio = i.id_municipio`;

async function getInternalId(visibleId, agencyCode = null) {
  if (agencyCode) {
    const [rows] = await pool.query(
      `SELECT ID_incidente FROM incidentes
       WHERE ID_visible = ? AND UPPER(IDAgencias) = ?
       LIMIT 1`,
      [visibleId, normalizeAgencyCode(agencyCode)],
    );
    return rows[0]?.ID_incidente ?? null;
  }
  const [rows] = await pool.query(
    `SELECT ID_incidente FROM incidentes WHERE ID_visible = ? LIMIT 1`,
    [visibleId],
  );
  return rows[0]?.ID_incidente ?? null;
}

function formatCommentTimestamp(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('es-CO', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

// [fecha] o [fecha] Autor al inicio de bloque (sin cuantificadores solapados: evita ReDoS)
const COMMENT_HEADER_LINE_RE = /^\[[^\]]+\](?:\s+[^\s[][^\n[]*|\s*)(?:\n|$)/;
const COMMENT_HEADER_PREFIX_RE = /^\[[^\]]+\](?:\s+[^\s[][^\n[]*)?/;

function plainCommentText(raw) {
  let text = String(raw ?? '').trim();
  while (COMMENT_HEADER_LINE_RE.test(text)) {
    text = text.replace(COMMENT_HEADER_PREFIX_RE, '').trim();
  }
  text = text.replace(/^---\s*\n?/, '').trim();
  return text;
}

function normalizeCommentKey(text) {
  return plainCommentText(text)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function splitCommentBlocks(raw) {
  return String(raw ?? '')
    .split(/\r?\n---\r?\n/)
    .map((block) => plainCommentText(block))
    .filter(Boolean);
}

function lastSerializedCommentPlain(serialized) {
  const blocks = splitCommentBlocks(serialized);
  return blocks.at(-1) || '';
}

/** Solo el texto nuevo a insertar (evita reinsertar todo el historial). */
function extractNewCommentPlain(incoming, previousSerialized) {
  const incomingText = String(incoming ?? '').trim();
  const prev = String(previousSerialized ?? '').trim();
  if (!incomingText) return '';
  if (incomingText === prev) return '';

  let extracted;
  if (prev && incomingText.startsWith(prev)) {
    extracted = plainCommentText(incomingText.slice(prev.length).replace(/^\r?\n?---\r?\n?/, ''));
  } else if (!incomingText.includes('\n---\n') && !/^\[[^\]]+\]/.test(incomingText)) {
    extracted = plainCommentText(incomingText);
  } else if (prev && incomingText.includes(prev)) {
    extracted = plainCommentText(incomingText.replace(prev, '').replace(/^\r?\n?---\r?\n?/, ''));
  } else {
    const blocks = splitCommentBlocks(incomingText);
    extracted = blocks.length > 1 ? blocks[blocks.length - 1] : plainCommentText(incomingText);
  }

  if (!extracted) return '';
  const prevLast = lastSerializedCommentPlain(prev);
  if (prevLast && normalizeCommentKey(prevLast) === normalizeCommentKey(extracted)) {
    return '';
  }
  return extracted;
}

function pushToGroupedMap(map, key, item) {
  if (!map[key]) {
    map[key] = [];
  }
  map[key].push(item);
}

function toPositiveId(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function groupedItems(map, key) {
  if (!map) return [];
  if (Array.isArray(map[key]) && map[key].length) return map[key];
  const n = Number(key);
  if (Number.isFinite(n) && Array.isArray(map[n]) && map[n].length) return map[n];
  const asString = String(key);
  if (Array.isArray(map[asString]) && map[asString].length) return map[asString];
  return map[key] || [];
}

async function loadComments(internalId) {
  const [rows] = await pool.query(
    `SELECT ci.Comentario, ci.FechaHora
     FROM comentarios_incidentes ci
     INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
     WHERE ci.ID_Incidente = ?
       AND ci.FechaHora >= i.FechaHora
     ORDER BY ci.FechaHora ASC, ci.ID_Comentario ASC`,
    [internalId],
  );
  return formatCommentRows(rows);
}

async function loadCommentsByIncident(internalIds, reader = pool) {
  if (!internalIds.length) return {};
  const ph = internalIds.map(() => '?').join(',');
  const [rows] = await reader.query(
    `SELECT ci.ID_Incidente AS internal_id, ci.Comentario, ci.FechaHora
     FROM comentarios_incidentes ci
     INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
     WHERE ci.ID_Incidente IN (${ph})
       AND ci.FechaHora >= i.FechaHora
     ORDER BY ci.ID_Incidente, ci.FechaHora ASC, ci.ID_Comentario ASC`,
    internalIds,
  );
  const grouped = {};
  for (const r of rows) (grouped[r.internal_id] ||= []).push(r);
  return Object.fromEntries(
    Object.entries(grouped).map(([id, list]) => [id, formatCommentRows(list)]),
  );
}

function formatCommentRows(rows) {
  if (!rows.length) return '';
  const seen = new Set();
  const blocks = [];
  for (const r of rows) {
    for (const plain of splitCommentBlocks(r.Comentario)) {
      const key = normalizeCommentKey(plain);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const ts = formatCommentTimestamp(r.FechaHora);
      blocks.push(ts ? `[${ts}]\n${plain}` : plain);
    }
  }
  return blocks.join('\n---\n');
}

async function loadLatestComment(internalId) {
  const [rows] = await pool.query(
    `SELECT ci.Comentario, ci.FechaHora
     FROM comentarios_incidentes ci
     INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
     WHERE ci.ID_Incidente = ?
       AND ci.FechaHora >= i.FechaHora
     ORDER BY ci.FechaHora DESC, ci.ID_Comentario DESC
     LIMIT 1`,
    [internalId],
  );
  if (!rows.length) return null;
  const plain = plainCommentText(rows[0].Comentario);
  if (!plain) return null;
  return {
    timestamp: formatCommentTimestamp(rows[0].FechaHora) || null,
    text: plain,
  };
}

const USER_FULL_NAME_SQL = `TRIM(CONCAT_WS(' ', u.Primer_Nombre, u.Segundo_Nombre, u.Primer_Apellido, u.Segundo_Apellido))`;

async function loadCommentHistory(internalId) {
  const [rows] = await pool.query(
    `SELECT ci.Comentario, ci.FechaHora,
            COALESCE(NULLIF(${USER_FULL_NAME_SQL}, ''), ci.ID_Usuario) AS author
     FROM comentarios_incidentes ci
     INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
     LEFT JOIN usuarios u ON u.ID_Usuario = ci.ID_Usuario AND u.ID_Agencia = ci.ID_Agencia
     WHERE ci.ID_Incidente = ?
       AND ci.FechaHora >= i.FechaHora
     ORDER BY ci.FechaHora DESC, ci.ID_Comentario DESC`,
    [internalId],
  );
  const seen = new Set();
  const list = [];
  for (const r of rows) {
    for (const plain of splitCommentBlocks(r.Comentario)) {
      const key = normalizeCommentKey(plain);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push({
        timestamp: formatCommentTimestamp(r.FechaHora) || null,
        text: plain,
        author: r.author || '',
      });
    }
  }
  return list;
}

async function loadStatusHistory(internalId) {
  const [rows] = await pool.query(
    `SELECT h.FechaHora AS changedAt,
            ea.Nombre_estado AS fromStatus,
            en.Nombre_estado AS toStatus,
            COALESCE(NULLIF(${USER_FULL_NAME_SQL}, ''), h.ID_usuario) AS user
     FROM historial_de_estado h
     LEFT JOIN estadosincidentes ea ON ea.ID_estado = h.ID_estado_anterior
     INNER JOIN estadosincidentes en ON en.ID_estado = h.ID_estado_nuevo
     LEFT JOIN usuarios u ON u.ID_Usuario = h.ID_usuario AND u.ID_Agencia = h.ID_Agencia
     WHERE h.ID_incidente = ?
     ORDER BY h.FechaHora ASC, h.ID_historial ASC`,
    [internalId],
  );
  return rows.map((r) => ({
    changedAt: r.changedAt,
    from: r.fromStatus ? mapStatusFromGi(r.fromStatus) : '',
    to: mapStatusFromGi(r.toStatus),
    user: r.user || '',
  }));
}

function mapIncidentRow(r, extras = {}) {
  return {
    ...r,
    status: mapStatusFromGi(r.status_raw),
    priority: mapPriorityFromGi(r.priority),
    internal_id: r.internal_id,
    comments: extras.comments ?? r.comments ?? '',
    contact_info: extras.contact_info ?? null,
    location_phone_number: extras.location_phone ?? null,
    operator_id: extras.operator_id ?? null,
    operator_name: extras.operator_name ?? r.operator_name ?? '',
    received_lat: extras.received_lat ?? null,
    received_lng: extras.received_lng ?? null,
    received_at: extras.received_at ?? null,
    location_phone: extras.location_phone ?? null,
  };
}

function coordsForPersist(body) {
  const lat = Number(body?.lat);
  const lng = Number(body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) return null;
  return { lat, lng };
}

function parseEventoCatalogId(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const prefixed = /^IT-(\d+)$/i.exec(text);
  return prefixed ? Number(prefixed[1]) : null;
}

async function findEventoIdForAgency(agency, eventoId) {
  if (!eventoId) return null;
  const [rows] = await pool.query(
    `SELECT ID_evento FROM eventos
     WHERE ID_evento = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
     LIMIT 1`,
    [eventoId, agency, agency],
  );
  return rows[0]?.ID_evento ?? null;
}

async function findEventoIdByName(agency, name) {
  const text = String(name ?? '').trim();
  if (!text || parseEventoCatalogId(text) != null) return null;
  const [rows] = await pool.query(
    `SELECT ID_evento FROM eventos
     WHERE TipoEvento = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
     LIMIT 1`,
    [text, agency, agency],
  );
  return rows[0]?.ID_evento ?? null;
}

async function resolveCatalogIds(agencyCode, body) {
  const { status, priority, priority_id, origin } = body || {};
  const agency = normalizeAgencyCode(agencyCode);
  const eventRaw = body?.eventId ?? body?.event_id;
  const typeRaw = body?.incidentTypeId ?? body?.incident_type_id;
  const nameRaw = body?.type;
  const eventWasSent = [eventRaw, typeRaw, nameRaw].some((value) => String(value ?? '').trim());

  let eventoId = await findEventoIdForAgency(
    agency,
    parseEventoCatalogId(eventRaw) ?? parseEventoCatalogId(typeRaw),
  );
  if (!eventoId) {
    eventoId =
      (await findEventoIdByName(agency, nameRaw)) ??
      (await findEventoIdByName(agency, eventRaw)) ??
      (await findEventoIdByName(agency, typeRaw));
  }
  if (!eventoId) {
    throw new HttpError(
      400,
      eventWasSent
        ? `El tipo de evento no existe para la agencia ${agency}.`
        : `Seleccione un tipo de evento.`,
    );
  }

  const statusName = mapStatusToGi(status || 'Nuevo');
  const [est] = await pool.query(
    `SELECT ID_estado FROM estadosincidentes
     WHERE Nombre_estado = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
     LIMIT 1`,
    [statusName, agency, agency],
  );
  const estadoId = est[0]?.ID_estado;
  if (!estadoId) {
    throw new HttpError(400, `El estado «${statusName}» no existe para la agencia ${agency}.`);
  }

  const priorityInput = String(priority ?? priority_id ?? '').trim();
  const priorityName = mapPriorityToGi(priorityInput || 'Media');
  const [pri] = await pool.query(
    `SELECT ID_prioridad FROM prioridades WHERE Prioridad = ? LIMIT 1`,
    [priorityName],
  );
  const prioridadId = pri[0]?.ID_prioridad;
  if (!prioridadId) {
    throw new HttpError(400, `La prioridad «${priorityName}» no existe en el catálogo.`);
  }

  const originName = String(origin || '').trim();
  let origenId = null;
  if (originName) {
    const [or] = await pool.query(
      `SELECT ID_Origen FROM origen
       WHERE Nombre = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
       LIMIT 1`,
      [originName, agency, agency],
    );
    origenId = or[0]?.ID_Origen;
  }

  if (!origenId) {
    throw new HttpError(
      400,
      originName
        ? `Origen "${originName}" no existe para la agencia ${agency}. Seleccione un origen del catálogo.`
        : `Origen es requerido. Seleccione un valor del catálogo de la agencia ${agency}.`,
    );
  }

  return { eventoId, estadoId, statusName, prioridadId, origenId, agency };
}

function formatVisibleId(internalId) {
  return `INC-${String(internalId).padStart(7, '0')}`;
}

async function fetchIncidentRows(whereSql, params, reader = pool) {
  const [rows] = await reader.query(
    `SELECT ${INCIDENT_BASE_SELECT}
     FROM incidentes i
     ${INCIDENT_JOINS}
     ${whereSql}`,
    params,
  );
  return rows;
}

async function latestLocationsByIncident(internalIds, reader = pool) {
  if (!internalIds.length) return {};
  const ph = internalIds.map(() => '?').join(',');
  const [rows] = await reader.query(
    `SELECT internal_id, received_lat, received_lng, received_at, location_phone
     FROM (
       SELECT ID_incidente AS internal_id, lat AS received_lat, \`long\` AS received_lng,
              FechaHora_recibido AS received_at, Numero_ubicacion AS location_phone,
              ROW_NUMBER() OVER (
                PARTITION BY ID_incidente
                ORDER BY FechaHora_recibido DESC, ID_solicitud DESC
              ) AS rn
       FROM ubicacion
       WHERE ID_incidente IN (${ph})
     ) t
     WHERE rn = 1`,
    internalIds,
  );
  return Object.fromEntries(rows.map(({ internal_id, ...loc }) => [internal_id, loc]));
}

async function latestLocationForIncident(internalId, visibleId, reader = pool) {
  const [rows] = await reader.query(
    `SELECT lat AS received_lat, \`long\` AS received_lng,
            FechaHora_recibido AS received_at, Numero_ubicacion AS location_phone
     FROM ubicacion
     WHERE ID_incidente = ?
     ORDER BY FechaHora_recibido DESC, ID_solicitud DESC
     LIMIT 1`,
    [internalId],
  );
  return rows[0] || null;
}

async function loadInvolvedPeople(internalIds, reader = pool) {
  if (!internalIds.length) return {};
  const ph = internalIds.map(() => '?').join(',');
  const commentsExpr = await personCommentHistoryExpr('details');
  const [rows] = await reader.query(
    `SELECT p.ID_incidente AS internal_id,
            CONCAT('PER-', p.ID_persona) AS id,
            p.Primer_Nombre AS primer_nombre,
            p.Segundo_Nombre AS segundo_nombre,
            p.Primer_Apellido AS primer_apellido,
            p.Segundo_Apellido AS segundo_apellido,
            TRIM(CONCAT(p.Primer_Nombre, ' ', IFNULL(p.Segundo_Nombre, ''), ' ', p.Primer_Apellido, ' ', IFNULL(p.Segundo_Apellido, ''))) AS name,
            p.ID_RolP AS role_id,
            rp.Nombre AS role,
            p.ID_Cargo AS cargo_id,
            cj.Cargo AS cargo,
            p.Contacto AS contact,
            p.Contacto AS phone,
            p.Numero_documento AS documentId,
            p.Tipo_documento AS documentType,
            td.Descripcion AS documentTypeName,
            p.ID_genero AS gender_id,
            g.Descripcion_genero AS gender,
            p.Comentarios AS persona_comentarios,
            ${commentsExpr}
     FROM personas p
     LEFT JOIN rolpersonas rp ON rp.ID_RolP = p.ID_RolP
     LEFT JOIN cargos_juez cj ON cj.ID_Cargo = p.ID_Cargo
     LEFT JOIN genero g ON g.ID_genero = p.ID_genero
     LEFT JOIN tipodocumentos td ON td.Tipo_documento = p.Tipo_documento
     WHERE p.ID_incidente IN (${ph})`,
    internalIds,
  );
  const map = {};
  for (const r of rows) {
    pushToGroupedMap(map, r.internal_id, {
      id: r.id,
      name: r.name?.replaceAll(/\s+/g, ' ').trim(),
      primerNombre: r.primer_nombre,
      segundoNombre: r.segundo_nombre,
      primerApellido: r.primer_apellido,
      segundoApellido: r.segundo_apellido,
      role: r.role || 'Testigo',
      roleId: r.role_id,
      cargoId: r.cargo_id ?? null,
      cargo: r.cargo || null,
      contact: r.contact,
      phone: r.phone,
      documentId: r.documentId,
      documentType: r.documentType,
      documentTypeName: r.documentTypeName,
      gender: r.gender,
      genderId: r.gender_id,
      comentarios: r.details || r.persona_comentarios || '',
      details: r.details || r.persona_comentarios || '',
    });
  }
  return map;
}

async function loadInvolvedVehicles(internalIds, reader = pool) {
  if (!internalIds.length) return {};
  const ph = internalIds.map(() => '?').join(',');
  const [rows] = await reader.query(
    `SELECT v.ID_incidente AS internal_id, v.ID_vehiculo AS vehicle_id,
            v.Placa AS plate, rv.Nombre AS role,
            v.Marca AS make, v.Modelo_linea AS model, v.Color AS color,
            v.FechaRegistro AS incidentDate,
            (SELECT cv.Comentarios FROM comentariosvehiculos cv
             WHERE cv.ID_vehiculo = v.ID_vehiculo
             ORDER BY cv.FechaHora DESC LIMIT 1) AS details
     FROM vehiculos v
     LEFT JOIN rolesvehiculo rv ON rv.ID_RolVehiculo = v.ID_RolV
     WHERE v.ID_incidente IN (${ph})`,
    internalIds,
  );
  const map = {};
  for (const r of rows) {
    pushToGroupedMap(map, r.internal_id, {
      plate: r.plate || '',
      role: r.role || '',
      make: r.make || '',
      model: r.model || '',
      color: r.color || '',
      details: r.details || '',
      incidentDate: r.incidentDate,
    });
  }
  return map;
}

async function loadPlaceComments(lugarIds, reader = pool) {
  if (!lugarIds.length) return {};
  const ph = lugarIds.map(() => '?').join(',');
  const [rows] = await reader.query(
    `SELECT ID_lugar, Comentario_lugar, FechaHora, ID_Usuario
     FROM comentarios_lugar
     WHERE ID_lugar IN (${ph})
     ORDER BY FechaHora ASC`,
    lugarIds,
  );
  const map = {};
  for (const r of rows) {
    pushToGroupedMap(map, r.ID_lugar, {
      text: r.Comentario_lugar || '',
      at: r.FechaHora,
      user: r.ID_Usuario || '',
    });
  }
  return map;
}

async function loadInvolvedPlaces(internalIds, reader = pool) {
  if (!internalIds.length) return {};
  const ph = internalIds.map(() => '?').join(',');
  const [rows] = await reader.query(
    `SELECT l.ID_incidente AS internal_id,
            l.ID_lugar AS lugar_id,
            CONCAT('LUG-', l.ID_lugar) AS id,
            l.Nombre_lugar AS name,
            l.Direccion_lugar AS address,
            l.ID_departamento AS department_id,
            l.ID_municipio AS municipality_id,
            d.nombre_departamento AS department_name,
            m.nombre_municipio AS municipality_name,
            l.Contacto AS contact,
            l.ID_Rol_lugar AS role_id,
            rl.Rol_lugar AS role_name
     FROM lugares l
     LEFT JOIN departamentos d ON d.id_departamento = l.ID_departamento
     LEFT JOIN municipios m ON m.id_municipio = l.ID_municipio
     LEFT JOIN roles_lugar rl ON rl.ID_Rol_Lugar = l.ID_Rol_lugar
     WHERE l.ID_incidente IN (${ph})
     ORDER BY l.Fecha_registro ASC`,
    internalIds,
  );
  const lugarIds = rows.map((r) => r.lugar_id).filter(Boolean);
  const commentsMap = await loadPlaceComments(lugarIds, reader);
  const map = {};
  for (const r of rows) {
    const history = commentsMap[r.lugar_id] || [];
    const comments = history
      .map((c) => c.text)
      .filter(Boolean)
      .join('\n');
    pushToGroupedMap(map, r.internal_id, {
      id: r.id,
      name: r.name || '',
      address: r.address || '',
      departmentId: toPositiveId(r.department_id),
      municipalityId: toPositiveId(r.municipality_id),
      departmentName: r.department_name || '',
      municipalityName: r.municipality_name || '',
      contact: r.contact || '',
      roleId: toPositiveId(r.role_id),
      roleName: r.role_name || '',
      comments,
      commentsHistory: history,
    });
  }
  return map;
}

async function purgeStaleIncidentComments(internalIds = [], executor = pool) {
  if (!internalIds.length) {
    await executor.query(
      `DELETE ci FROM comentarios_incidentes ci
       INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
       WHERE ci.FechaHora < i.FechaHora`,
    );
    await executor.query(
      `DELETE ai FROM auditoria_incidente ai
       INNER JOIN incidentes i ON i.ID_incidente = ai.incidentes_id
       WHERE ai.fecha < i.FechaHora`,
    );
    return;
  }
  const ph = internalIds.map(() => '?').join(',');
  await executor.query(
    `DELETE ci FROM comentarios_incidentes ci
     INNER JOIN incidentes i ON i.ID_incidente = ci.ID_Incidente
     WHERE ci.ID_Incidente IN (${ph})
       AND ci.FechaHora < i.FechaHora`,
    internalIds,
  );
  await executor.query(
    `DELETE ai FROM auditoria_incidente ai
     INNER JOIN incidentes i ON i.ID_incidente = ai.incidentes_id
     WHERE ai.incidentes_id IN (${ph})
       AND ai.fecha < i.FechaHora`,
    internalIds,
  );
}

async function hydrateIncidents(rows, reader = pool) {
  if (!rows.length) return [];
  const internalIds = rows.map((r) => r.internal_id);
  await purgeStaleIncidentComments(internalIds, reader);
  const [peopleMap, vehMap, placesMap, commentsMap, locationsMap] = await Promise.all([
    loadInvolvedPeople(internalIds, reader),
    loadInvolvedVehicles(internalIds, reader),
    loadInvolvedPlaces(internalIds, reader),
    loadCommentsByIncident(internalIds, reader),
    latestLocationsByIncident(internalIds, reader),
  ]);

  return rows.map((r) => {
    const incident = mapIncidentRow(r, {
      comments: commentsMap[r.internal_id] || '',
      ...locationsMap[r.internal_id],
      operator_name: r.operator_name || '',
    });
    incident.involvedPeople = groupedItems(peopleMap, r.internal_id);
    incident.involvedPlaces = groupedItems(placesMap, r.internal_id);
    incident.involvedVehicles = groupedItems(vehMap, r.internal_id);
    return incident;
  });
}

async function listIncidents(agencyCode, { closedLimit = 500 } = {}) {
  const agency = normalizeAgencyCode(agencyCode);
  const closing = [...CLOSING_STATUSES];
  const statusPh = closing.map(() => '?').join(',');
  const baseWhere = `WHERE (i.ID_visible IS NULL OR i.ID_visible NOT LIKE 'CAT-PERS-%')
       AND UPPER(i.IDAgencias) = ?`;
  const [openRows, closedRows] = await Promise.all([
    fetchIncidentRows(
      `${baseWhere} AND es.Nombre_estado NOT IN (${statusPh})
       ORDER BY i.ID_incidente DESC`,
      [agency, ...closing],
    ),
    fetchIncidentRows(
      `${baseWhere} AND es.Nombre_estado IN (${statusPh})
       ORDER BY i.ID_incidente DESC LIMIT ?`,
      [agency, ...closing, closedLimit],
    ),
  ]);
  const rows = [...openRows, ...closedRows].sort((a, b) => b.internal_id - a.internal_id);
  return hydrateIncidents(rows);
}

async function getIncident(visibleId, agencyCode = null) {
  const agency = agencyCode ? normalizeAgencyCode(agencyCode) : null;
  const rows = agency
    ? await fetchIncidentRows(`WHERE i.ID_visible = ? AND UPPER(i.IDAgencias) = ?`, [
        visibleId,
        agency,
      ])
    : await fetchIncidentRows(`WHERE i.ID_visible = ?`, [visibleId]);
  if (!rows.length) return null;
  const [inc] = await hydrateIncidents(rows);
  return inc;
}

async function insertComment(conn, internalId, text, userCtx) {
  const plain = plainCommentText(text);
  if (!plain) return;
  const [latestRows] = await conn.query(
    `SELECT Comentario, FechaHora FROM comentarios_incidentes
     WHERE ID_Incidente = ?
     ORDER BY FechaHora DESC, ID_Comentario DESC
     LIMIT 1`,
    [internalId],
  );
  const latest = latestRows[0];
  if (latest && normalizeCommentKey(latest.Comentario) === normalizeCommentKey(plain)) {
    const ageMs = Date.now() - new Date(latest.FechaHora).getTime();
    if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 15_000) return;
  }
  await conn.query(
    `INSERT INTO comentarios_incidentes (ID_Incidente, Comentario, ID_Usuario, ID_Agencia)
     VALUES (?,?,?,?)`,
    [internalId, plain, userCtx.userId, userCtx.agencyCode],
  );
}

async function replaceInvolvedPlaces(conn, internalId, places, userCtx, agencyCode) {
  await conn.query(
    `DELETE cl FROM comentarios_lugar cl
     INNER JOIN lugares l ON l.ID_lugar = cl.ID_lugar
     WHERE l.ID_incidente = ?`,
    [internalId],
  );
  await conn.query(`DELETE FROM lugares WHERE ID_incidente = ?`, [internalId]);

  for (const place of places || []) {
    const name = String(place.name || place.nombre || '').trim();
    const address = String(place.address || place.direccion || place.direccion_lugar || '').trim();
    const roleHint = toPositiveId(place.roleId ?? place.role_id);
    const deptHint = toPositiveId(place.departmentId ?? place.department_id);
    if (!name && !address && !roleHint && !deptHint) continue;
    const safeName = name.substring(0, 100);
    const safeAddress = address.substring(0, 100);

    let roleId = toPositiveId(place.roleId ?? place.role_id);
    if (roleId) {
      const [ownRole] = await conn.query(
        `SELECT ID_Rol_Lugar FROM roles_lugar
         WHERE ID_Rol_Lugar = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
         LIMIT 1`,
        [roleId, agencyCode, agencyCode],
      );
      roleId = ownRole[0]?.ID_Rol_Lugar;
    }
    if (!roleId && place.roleName) {
      const [roles] = await conn.query(
        `SELECT ID_Rol_Lugar FROM roles_lugar
         WHERE Rol_lugar = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
         LIMIT 1`,
        [place.roleName, agencyCode, agencyCode],
      );
      roleId = roles[0]?.ID_Rol_Lugar;
    }
    if (!roleId) {
      throw new HttpError(400, 'Seleccione un rol de lugar válido para la agencia.');
    }

    const deptId = toPositiveId(place.departmentId ?? place.department_id);
    const muniId = toPositiveId(place.municipalityId ?? place.municipality_id);
    const contact =
      String(place.contact || place.contacto || '').trim().substring(0, 100) || null;

    const insertLugar = (departmentId, municipalityId) =>
      conn.query(
        `INSERT INTO lugares
          (Nombre_lugar, Direccion_lugar, ID_departamento, ID_municipio, Contacto, ID_Rol_lugar, ID_incidente)
         VALUES (?,?,?,?,?,?,?)`,
        [safeName, safeAddress, departmentId, municipalityId, contact, roleId, internalId],
      );

    let result;
    try {
      [result] = await insertLugar(deptId, muniId);
    } catch (err) {
      if (err?.code !== 'ER_NO_REFERENCED_ROW_2' && err?.code !== 'ER_NO_REFERENCED_ROW') throw err;
      throw new HttpError(400, 'El departamento o el municipio del lugar no existe.');
    }

    const commentText = String(place.comments || place.comentario || '').trim();
    if (commentText && userCtx.userId) {
      await conn.query(
        `INSERT INTO comentarios_lugar (ID_lugar, ID_Usuario, ID_Agencia, Comentario_lugar)
         VALUES (?,?,?,?)`,
        [result.insertId, userCtx.userId, agencyCode, commentText.substring(0, 200)],
      );
    }
  }
}

async function clearInvolvedForIncident(conn, internalId) {
  await conn.query(
    `DELETE cp FROM comentariospersonas cp
     INNER JOIN personas p ON p.ID_persona = cp.ID_persona
     WHERE p.ID_incidente = ?`,
    [internalId],
  );
  await conn.query(`DELETE FROM personas WHERE ID_incidente = ? AND ID_incidente IS NOT NULL`, [
    internalId,
  ]);
  await deleteVehicleCommentsForIncident(conn, internalId);
  await conn.query(`DELETE FROM vehiculos WHERE ID_incidente = ?`, [internalId]);
}

function parseFullPersonName(fullName) {
  const names = String(fullName).trim().split(/\s+/);
  const primerNombre = names[0] || '';
  if (names.length > 3) {
    return {
      primerNombre,
      segundoNombre: names[1] ?? null,
      primerApellido: names.at(-2) ?? '',
      segundoApellido: names.at(-1) ?? null,
    };
  }
  if (names.length > 2) {
    return {
      primerNombre,
      segundoNombre: null,
      primerApellido: names.at(-2) ?? '',
      segundoApellido: names.at(-1) ?? null,
    };
  }
  return {
    primerNombre,
    segundoNombre: null,
    primerApellido: names[1] || '',
    segundoApellido: null,
  };
}

function pickPersonNameFields(person) {
  let primerNombre = String(person.primerNombre || person.primer_nombre || '').trim();
  let segundoNombre = String(person.segundoNombre || person.segundo_nombre || '').trim() || null;
  let primerApellido = String(person.primerApellido || person.primer_apellido || '').trim();
  let segundoApellido = String(person.segundoApellido || person.segundo_apellido || '').trim() || null;

  if (!primerNombre && String(person.name || '').trim()) {
    return parseFullPersonName(String(person.name));
  }
  return { primerNombre, segundoNombre, primerApellido, segundoApellido };
}

async function resolvePersonRoleId(conn, person, agencyCode) {
  const raw = person.roleId ?? person.role_id ?? null;
  const roleId = Number(raw);
  if (Number.isFinite(roleId) && roleId > 0) {
    const [own] = await conn.query(
      `SELECT ID_RolP FROM rolpersonas
       WHERE ID_RolP = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
       LIMIT 1`,
      [roleId, agencyCode, agencyCode],
    );
    if (own[0]?.ID_RolP) return own[0].ID_RolP;
  }

  const roleName = PERSON_ROLE_TO_GI[person.role] || person.role;
  if (roleName) {
    const [roles] = await conn.query(
      `SELECT ID_RolP FROM rolpersonas
       WHERE Nombre = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
       LIMIT 1`,
      [roleName, agencyCode, agencyCode],
    );
    if (roles[0]?.ID_RolP) return roles[0].ID_RolP;
  }

  throw new HttpError(400, 'Seleccione un rol de solicitante válido para la agencia.');
}

async function resolveJudgeCargoId(conn, person, roleId, agencyCode) {
  const raw = person.cargoId ?? person.cargo_id ?? null;
  if (raw == null || raw === '') return null;
  const cargoId = Number(raw);
  if (!Number.isFinite(cargoId) || cargoId <= 0) return null;

  const [rows] = await conn.query(
    `SELECT ID_Cargo FROM cargos_juez
     WHERE ID_Cargo = ?
       AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
       AND (ID_RolP IS NULL OR ID_RolP = ?)
     LIMIT 1`,
    [cargoId, agencyCode, agencyCode, roleId],
  );
  return rows[0]?.ID_Cargo ?? null;
}

async function insertInvolvedPerson(conn, internalId, person, userCtx, agencyCode) {
  const { primerNombre, segundoNombre, primerApellido, segundoApellido } =
    pickPersonNameFields(person);
  if (!primerNombre || !primerApellido) return;

  const rolP = await resolvePersonRoleId(conn, person, agencyCode);
  const cargoId = await resolveJudgeCargoId(conn, person, rolP, agencyCode);
  const comentarios = person.comentarios ?? person.details ?? null;
  const sharePointUrl = String(comentarios || '').trim() || null;
  const genderId = person.genderId ?? person.gender_id ?? null;
  const tipoDocumento = await resolveDocumentTypeCode(
    person.documentType || person.tipo_documento,
    conn,
  );

  const [personResult] = await conn.query(
    `INSERT INTO personas
      (Primer_Nombre, Segundo_Nombre, Primer_Apellido, Segundo_Apellido, ID_RolP, ID_Cargo,
       Contacto, Tipo_documento, Numero_documento, Comentarios, ID_incidente,
       ID_Agencia, ID_Usuario, ID_genero)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      primerNombre,
      segundoNombre,
      primerApellido,
      segundoApellido,
      rolP,
      cargoId,
      person.contact || person.phone || null,
      tipoDocumento,
      person.documentId || null,
      sharePointUrl ? sharePointUrl.substring(0, 500) : null,
      internalId,
      agencyCode,
      userCtx.userId,
      genderId,
    ],
  );

  const commentText = String(comentarios || '').trim();
  if (commentText && userCtx.userId && personResult.insertId) {
    await insertPersonComment(
      conn,
      personResult.insertId,
      commentText,
      userCtx.userId,
      agencyCode,
    );
  }

  await ensureCatalogPerson(
    conn,
    {
      primerNombre,
      segundoNombre,
      primerApellido,
      segundoApellido,
      roleId: rolP,
      cargoId,
      contacto: person.contact || person.phone || null,
      tipoDocumento,
      numeroDocumento: person.documentId || null,
      userId: userCtx.userId,
      genderId,
    },
    agencyCode,
  );
}

function vehicleHasCatalogData(vehicle) {
  return (
    !!String(vehicle.color || '').trim() ||
    !!String(vehicle.make || '').trim() ||
    !!String(vehicle.model || '').trim() ||
    !!String(vehicle.details || '').trim()
  );
}

async function resolveVehicleRoleId(conn, roleName, agencyCode) {
  const name = String(roleName || '').trim();
  if (!name) {
    throw new HttpError(400, 'Seleccione el rol del vehículo.');
  }
  const [roles] = await conn.query(
    `SELECT ID_RolVehiculo FROM rolesvehiculo
     WHERE Nombre = ? AND UPPER(ID_Agencia) IN (UPPER(?), LOWER(?))
     LIMIT 1`,
    [name, agencyCode, agencyCode],
  );
  if (roles[0]?.ID_RolVehiculo) return roles[0].ID_RolVehiculo;
  throw new HttpError(400, `El rol del vehículo «${name}» no existe para la agencia.`);
}

async function insertInvolvedVehicle(conn, internalId, vehicle, userCtx, agencyCode) {
  const plate = String(vehicle.plate || '').trim();
  const roleName = String(vehicle.role || '').trim();
  if (!roleName && !plate && !vehicleHasCatalogData(vehicle)) return;

  const rolV = await resolveVehicleRoleId(conn, roleName, agencyCode);
  const [types] = await conn.query(
    `SELECT ID_TipoVehi FROM tipovehiculo ORDER BY ID_TipoVehi LIMIT 1`,
  );
  const [vehResult] = await conn.query(
    `INSERT INTO vehiculos
      (ID_RolV, ID_TipoVehi, Placa, Color, Marca, Modelo_linea, ID_incidente, ID_Agencia, ID_Usuario)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      rolV,
      types[0]?.ID_TipoVehi || 1,
      plate ? plate.toUpperCase() : null,
      vehicle.color || null,
      vehicle.make || null,
      vehicle.model || null,
      internalId,
      agencyCode,
      userCtx.userId,
    ],
  );

  const commentText = String(vehicle.details || '').trim();
  if (commentText && vehResult.insertId && userCtx.userId) {
    await insertVehicleComment(conn, vehResult.insertId, commentText, userCtx.userId, agencyCode);
  }
}

async function replaceInvolved(conn, internalId, people, vehicles, places, userCtx, agencyCode) {
  await clearInvolvedForIncident(conn, internalId);
  await replaceInvolvedPlaces(conn, internalId, places, userCtx, agencyCode);

  for (const person of people || []) {
    await insertInvolvedPerson(conn, internalId, person, userCtx, agencyCode);
  }
  for (const vehicle of vehicles || []) {
    await insertInvolvedVehicle(conn, internalId, vehicle, userCtx, agencyCode);
  }
}

async function tryDelete(conn, sql, params) {
  try {
    await conn.query(sql, params);
  } catch (err) {
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  }
}

async function insertEstadoHistorial(conn, internalId, estadoAnteriorId, estadoNuevoId, userCtx, agency) {
  await conn.query(
    `INSERT INTO historial_de_estado
      (ID_incidente, ID_estado_anterior, ID_estado_nuevo, ID_usuario, ID_Agencia)
     VALUES (?,?,?,?,?)`,
    [internalId, estadoAnteriorId, estadoNuevoId, userCtx?.userId ?? null, agency],
  );
}

async function clearRecycledIncidentResidue(conn, internalId) {
  await conn.query(`DELETE FROM comentarios_incidentes WHERE ID_Incidente = ?`, [internalId]);
  await conn.query(`DELETE FROM auditoria_incidente WHERE incidentes_id = ?`, [internalId]);
  await tryDelete(conn, `DELETE FROM comunicacion WHERE ID_incidente = ?`, [internalId]);
  await tryDelete(conn, `DELETE FROM notificaciones_usuarios WHERE incidente_id = ?`, [internalId]);
  await tryDelete(
    conn,
    `DELETE im FROM incidente_medidas im
     INNER JOIN gestion_medidas gm ON gm.ID_gestion = im.ID_gestion
     WHERE gm.ID_incidente = ?`,
    [internalId],
  );
  await tryDelete(conn, `DELETE FROM gestion_medidas WHERE ID_incidente = ?`, [internalId]);
}

async function createIncident(body, user) {
  const agencyCode = requireUserAgency(user);
  const userCtx = await resolveUserContext(user?.sub, agencyCode);
  const cats = await resolveCatalogIds(agencyCode, body);
  await assertPonalEventAllowed(agencyCode, body.status, cats.eventoId);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const coords = coordsForPersist(body);
    const [result] = await conn.query(
      `INSERT INTO incidentes
        (FechaHora, ID_evento, ID_Origen, ANI, Direccion, Latitud, Longitud,
         IDAgencias, ID_visible, id_departamento, id_municipio, ID_estado, ID_prioridad,
         Fecha_cierre)
       VALUES (NOW(),?,?,?,?,?,?,?,?,?,?,?,?, IF(?, NOW(), NULL))`,
      [
        cats.eventoId,
        cats.origenId,
        body.phone || body.ani || null,
        body.location || 'Sin dirección',
        coords?.lat ?? 0,
        coords?.lng ?? 0,
        cats.agency,
        null,
        body.departmentId ?? body.department_id ?? null,
        body.municipalityId ?? body.municipality_id ?? null,
        cats.estadoId,
        cats.prioridadId,
        isClosingStatus(cats.statusName),
      ],
    );
    const internalId = result.insertId;
    const visibleId = formatVisibleId(internalId);
    await conn.query(`UPDATE incidentes SET ID_visible = ? WHERE ID_incidente = ?`, [
      visibleId,
      internalId,
    ]);
    await clearRecycledIncidentResidue(conn, internalId);
    await insertEstadoHistorial(conn, internalId, null, cats.estadoId, userCtx, cats.agency);
    if (body.comments) {
      const plain = extractNewCommentPlain(body.comments, '');
      if (plain) await insertComment(conn, internalId, plain, userCtx);
    }
    await replaceInvolved(
      conn,
      internalId,
      body.involvedPeople,
      body.involvedVehicles,
      body.involvedPlaces,
      userCtx,
      cats.agency,
    );
    await linkLocationToIncident(
      internalId,
      {
        requestId: body.locationRequestId ?? body.location_request_id,
        solicitudId: body.locationSolicitudId ?? body.location_solicitud_id,
        phone: body.locationPhoneNumber ?? body.phone ?? body.ani,
      },
      conn,
    );
    await syncLinkedLocationCoords(internalId, coords?.lat, coords?.lng, conn);
    await conn.commit();
    return visibleId;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function findReopenTargetStatus(conn, statusName, agency) {
  const [[target]] = await conn.query(
    `SELECT ID_estado AS id, Nombre_estado AS name FROM estadosincidentes
     WHERE Nombre_estado = ? AND UPPER(ID_Agencia) = UPPER(?) LIMIT 1`,
    [mapStatusToGi(statusName), agency],
  );
  if (!target?.id || isFinalState(mapStatusFromGi(target.name))) {
    throw new HttpError(400, 'Seleccione un estado válido para reabrir el incidente.');
  }
  return target;
}

async function reopenIncident(visibleId, reason, statusName, user) {
  const agencyCode = requireUserAgency(user);
  const isAdmin = await giRoles.checkRolePermission(user?.role_id, agencyCode, 'Administración', 'edit');
  if (!isAdmin) {
    throw new HttpError(403, 'Solo un administrador puede reabrir un incidente cerrado.');
  }
  const motivo = plainCommentText(reason);
  if (!motivo) throw new HttpError(400, 'Escriba el motivo de la reapertura.');
  const requestedStatus = String(statusName ?? '').trim();
  if (!requestedStatus) throw new HttpError(400, 'Seleccione el estado con el que se reabre el incidente.');
  const internalId = await getInternalId(visibleId, agencyCode);
  if (!internalId) return null;
  const userCtx = await resolveUserContext(user?.sub, agencyCode);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query(
      `SELECT i.ID_estado, i.IDAgencias, es.Nombre_estado
       FROM incidentes i JOIN estadosincidentes es ON es.ID_estado = i.ID_estado
       WHERE i.ID_incidente = ? FOR UPDATE`,
      [internalId],
    );
    if (mapStatusFromGi(row?.Nombre_estado) !== STATUS_CERRADO) {
      throw new HttpError(409, 'Solo se pueden reabrir incidentes en estado «Cerrado».');
    }
    const target = await findReopenTargetStatus(conn, requestedStatus, row.IDAgencias);
    const targetName = mapStatusFromGi(target.name);
    await conn.query(`UPDATE incidentes SET ID_estado = ?, Fecha_cierre = NULL WHERE ID_incidente = ?`, [
      target.id,
      internalId,
    ]);
    await insertEstadoHistorial(conn, internalId, row.ID_estado, target.id, userCtx, row.IDAgencias);
    await insertComment(
      conn,
      internalId,
      `Reapertura del incidente (${STATUS_CERRADO} → ${targetName}): ${motivo}`,
      userCtx,
    );
    await conn.commit();
    return { from: STATUS_CERRADO, to: targetName };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

function assertIncidentStatusChange(currentStatus, newStatus, agencyCode) {
  if (!newStatus || newStatus === currentStatus) return;
  if (isFinalState(currentStatus)) {
    throw new HttpError(
      409,
      `El incidente está en estado final "${currentStatus}" y no puede modificarse.`,
    );
  }
  if (String(agencyCode).toUpperCase() === 'CSJ' && !isTransitionAllowed(currentStatus, newStatus)) {
    throw new HttpError(
      409,
      `Transición no permitida: «${currentStatus}» → «${newStatus}».`,
    );
  }
  if (!isForwardStatusTransition(currentStatus, newStatus, agencyCode)) {
    throw new HttpError(
      409,
      `No se puede retroceder el estado del incidente: «${currentStatus}» → «${newStatus}».`,
    );
  }
}

function checkMedidasAsignadasNoRiesgoOrdinario(newStatus, cerremGuardado, gestion) {
  if (newStatus === STATUS_MEDIDAS_ASIGNADAS && cerremGuardado && isRiesgoOrdinario(gestion)) {
    throw new HttpError(
      409,
      'Riesgo Ordinario guardado: no requiere medidas de seguridad. Cierre el incidente en «Cerrado».',
    );
  }
}

function checkMedidasAsignadasRequiereCerrem(newStatus, currentStatus, cerremGuardado) {
  if (
    newStatus === STATUS_MEDIDAS_ASIGNADAS &&
    !cerremGuardado &&
    (currentStatus === STATUS_EN_EVALUACION_CERREM ||
      currentStatus === STATUS_ENVIADO_CERREM ||
      currentStatus === STATUS_REITERACIONES)
  ) {
    throw new HttpError(
      409,
      'Guarde la decisión CERREM en la pestaña Medidas (resolución y nivel de riesgo) antes de pasar a «En gestión Ponal».',
    );
  }
}

function checkReiteracionesRules(newStatus, cerremGuardado, gestion) {
  if (newStatus !== STATUS_REITERACIONES) return;

  if (cerremGuardado && isRiesgoOrdinario(gestion)) {
    throw new HttpError(409, 'Riesgo Ordinario guardado: no aplica el estado «Reiteraciones».');
  }
}

function normalizeEvento(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function isEventoPonal(eventName) {
  const name = normalizeEvento(eventName);
  if (!name.includes('medidas')) return false;
  return name.includes('funcionario') || name.includes('sede');
}

async function assertPonalEventAllowed(agencyCode, newStatus, eventoId) {
  if (String(agencyCode || '').toUpperCase() !== 'CSJ') return;
  if (mapStatusFromGi(newStatus) !== STATUS_MEDIDAS_ASIGNADAS && newStatus !== STATUS_MEDIDAS_ASIGNADAS) {
    return;
  }
  const [rows] = await pool.query(
    `SELECT TipoEvento, Descripcion FROM eventos WHERE ID_evento = ? LIMIT 1`,
    [eventoId],
  );
  const evento = rows[0];
  const allowed =
    isEventoPonal(evento?.TipoEvento) || isEventoPonal(evento?.Descripcion);
  if (!allowed) {
    throw new HttpError(
      409,
      '«En gestión Ponal» solo aplica a solicitudes de medidas de seguridad de funcionarios o de sedes judiciales.',
    );
  }
}

async function assertRiesgoTransitionRules(agencyCode, currentStatus, newStatus, visibleId) {
  if (String(agencyCode).toUpperCase() !== 'CSJ' || !newStatus || newStatus === currentStatus) {
    return;
  }

  const gestion = await getGestionByIncidente(visibleId);
  const cerremGuardado =
    Boolean(String(gestion?.resolucion_cerrem || '').trim()) && Boolean(gestion?.ID_riesgo);

  checkMedidasAsignadasNoRiesgoOrdinario(newStatus, cerremGuardado, gestion);
  checkMedidasAsignadasRequiereCerrem(newStatus, currentStatus, cerremGuardado);
  checkReiteracionesRules(newStatus, cerremGuardado, gestion);
}

async function assertCommentIfRequired(currentStatus, newStatus, internalId, body) {
  if (!requiresComment(newStatus)) return;
  const missingCommentError = new HttpError(
    409,
    'Debe agregar un comentario al registrar el estado «Reiteraciones».',
  );
  const prev = await loadComments(internalId);
  const incoming = String(body.comments ?? '');

  if (
    currentStatus === STATUS_REITERACIONES &&
    newStatus === STATUS_REITERACIONES &&
    (!incoming.trim() || incoming === prev)
  ) {
    return;
  }

  if (!extractNewCommentPlain(incoming, prev)) {
    throw missingCommentError;
  }
}

async function assertMedidasIfRequired(newStatus, visibleId, agencyCode) {
  const gestion = await getGestionByIncidente(visibleId);
  const isCsj = String(agencyCode || '').toUpperCase() === 'CSJ';

  if (newStatus === STATUS_CERRADO && isCsj && requiresMedidasForGestion(gestion)) {
    const tieneMedidas = await hasAssignedMedidas(visibleId);
    if (!tieneMedidas) {
      throw new HttpError(
        409,
        'El nivel de riesgo Extraordinario requiere asignar medidas de seguridad antes de cerrar el incidente.',
      );
    }
    return;
  }

  if (!newStatus || newStatus === STATUS_CERRADO || !requiresMedidas(newStatus)) return;
  const tieneMedidas = await hasAssignedMedidas(visibleId);
  if (!tieneMedidas) {
    throw new HttpError(
      409,
      'Debe asignar al menos una medida de seguridad en «En gestión UNP» antes de guardar el estado «En gestión Ponal».',
    );
  }
}

async function persistIncidentUpdate(conn, internalId, body, userCtx, cats) {
  const coords = coordsForPersist(body);
  const [[current]] = await conn.query(
    `SELECT ID_estado FROM incidentes WHERE ID_incidente = ? FOR UPDATE`,
    [internalId],
  );
  await conn.query(
    `UPDATE incidentes SET
       ID_evento = ?, ID_Origen = ?, ANI = ?, Direccion = ?,
       Latitud = CASE WHEN ? IS NULL THEN Latitud ELSE ? END,
       Longitud = CASE WHEN ? IS NULL THEN Longitud ELSE ? END,
       id_departamento = ?, id_municipio = ?,
       ID_estado = ?, ID_prioridad = ?,
       Fecha_cierre = CASE WHEN ? THEN COALESCE(Fecha_cierre, NOW()) ELSE NULL END
     WHERE ID_incidente = ?`,
    [
      cats.eventoId,
      cats.origenId,
      body.phone ?? body.ani ?? null,
      body.location ?? 'Sin dirección',
      coords?.lat ?? null,
      coords?.lat ?? null,
      coords?.lng ?? null,
      coords?.lng ?? null,
      body.departmentId ?? body.department_id ?? null,
      body.municipalityId ?? body.municipality_id ?? null,
      cats.estadoId,
      cats.prioridadId,
      isClosingStatus(cats.statusName),
      internalId,
    ],
  );
  if (current && current.ID_estado !== cats.estadoId) {
    await insertEstadoHistorial(conn, internalId, current.ID_estado, cats.estadoId, userCtx, cats.agency);
  }
  if (body.comments) {
    const prev = await loadComments(internalId);
    const plain = extractNewCommentPlain(body.comments, prev);
    if (plain) await insertComment(conn, internalId, plain, userCtx);
  }
  await replaceInvolved(
    conn,
    internalId,
    body.involvedPeople,
    body.involvedVehicles,
    body.involvedPlaces,
    userCtx,
    cats.agency,
  );
  await syncLinkedLocationCoords(internalId, coords?.lat, coords?.lng, conn);
}

async function updateIncident(visibleId, body, user) {
  const agencyCode = requireUserAgency(user);
  const internalId = await getInternalId(visibleId, agencyCode);
  if (!internalId) return null;
  const userCtx = await resolveUserContext(user?.sub, agencyCode);

  const [currentRows] = await pool.query(
    `SELECT es.Nombre_estado FROM incidentes i
     JOIN estadosincidentes es ON es.ID_estado = i.ID_estado
     WHERE i.ID_incidente = ?`,
    [internalId],
  );
  const currentStatusRaw = currentRows[0]?.Nombre_estado;
  const currentStatus = mapStatusFromGi(currentStatusRaw);
  const effectiveBody = keepsMostAdvancedStatus(currentStatus, body.status, agencyCode)
    ? { ...body, status: currentStatus }
    : body;
  const newStatus = effectiveBody.status;
  const cats = await resolveCatalogIds(agencyCode, effectiveBody);

  assertIncidentStatusChange(currentStatus, newStatus, agencyCode);
  await assertPonalEventAllowed(agencyCode, newStatus, cats.eventoId);
  await assertRiesgoTransitionRules(agencyCode, currentStatus, newStatus, visibleId);
  await assertCommentIfRequired(currentStatus, newStatus, internalId, effectiveBody);
  await assertMedidasIfRequired(newStatus, visibleId, agencyCode);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await persistIncidentUpdate(conn, internalId, effectiveBody, userCtx, cats);
    await conn.commit();
    return visibleId;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function deleteIncident(visibleId) {
  const internalId = await getInternalId(visibleId);
  if (!internalId) return 0;
  await pool.query(
    `DELETE cl FROM comentarios_lugar cl
     INNER JOIN lugares l ON l.ID_lugar = cl.ID_lugar
     WHERE l.ID_incidente = ?`,
    [internalId],
  );
  await pool.query(`DELETE FROM lugares WHERE ID_incidente = ?`, [internalId]);
  await pool.query(
    `DELETE cp FROM comentariospersonas cp
     INNER JOIN personas p ON p.ID_persona = cp.ID_persona
     WHERE p.ID_incidente = ?`,
    [internalId],
  );
  await pool.query(`DELETE FROM personas WHERE ID_incidente = ?`, [internalId]);
  await deleteVehicleCommentsForIncident(pool, internalId);
  await pool.query(`DELETE FROM vehiculos WHERE ID_incidente = ?`, [internalId]);
  await pool.query(`DELETE FROM comentarios_incidentes WHERE ID_Incidente = ?`, [internalId]);
  await pool.query(`DELETE FROM auditoria_incidente WHERE incidentes_id = ?`, [internalId]);
  const [r] = await pool.query(`DELETE FROM incidentes WHERE ID_incidente = ?`, [internalId]);
  return r.affectedRows;
}

function auditActorFields(actor, isCreation) {
  if (!String(actor || '').trim()) return {};
  if (isCreation) {
    return { actorDisplayName: actor, creatorDisplayName: actor };
  }
  return { actorDisplayName: actor };
}

function buildAuditDetailsPayload(details, actorDisplayName, { isCreation = false } = {}) {
  const actor = String(actorDisplayName || '').trim();
  const actorFields = auditActorFields(actor, isCreation);
  if (Array.isArray(details)) {
    return Object.keys(actorFields).length
      ? { ...actorFields, changes: details }
      : { changes: details };
  }
  if (details && typeof details === 'object') {
    return { ...actorFields, ...details };
  }
  return Object.keys(actorFields).length ? actorFields : null;
}

async function writeAudit(conn, { incidentId, user, action, changes, details, creatorDisplayName, actorDisplayName }) {
  const agencyCode = requireUserAgency(user);
  const internalId = await getInternalId(incidentId, agencyCode);
  if (!internalId) return;
  const userCtx = await resolveUserContext(user?.sub, agencyCode);
  const id = logId();
  const resolvedActor = actorDisplayName ?? creatorDisplayName ?? user?.name ?? null;
  const isCreation = String(action || '')
    .toLowerCase()
    .startsWith('creaci');
  const detailsPayload = buildAuditDetailsPayload(details, resolvedActor, { isCreation });
  await conn.query(
    `INSERT INTO auditoria_incidente
      (id_transaccion_incidentes, incidentes_id, usuarios_id, Id_agencia, accion, Numero_de_Cambios, detalles)
     VALUES (?,?,?,?,?,?,?)`,
    [
      id,
      internalId,
      userCtx.userId,
      userCtx.agencyCode,
      action,
      changes || null,
      detailsPayload ? JSON.stringify(detailsPayload) : null,
    ],
  );
}

async function getEditVersion(visibleId, agencyCode) {
  const internalId = await getInternalId(visibleId, agencyCode);
  if (!internalId) return 0;
  const [rows] = await pool.query(
    `SELECT ${INCIDENT_EDIT_VERSION_SQL} AS edit_version FROM incidentes i WHERE i.ID_incidente = ?`,
    [internalId],
  );
  return Number(rows[0]?.edit_version) || 0;
}

async function assertNoConcurrentEdit(visibleId, baseVersion, user) {
  if (baseVersion === undefined || baseVersion === null || baseVersion === '') return;
  const base = Number(baseVersion);
  if (!Number.isFinite(base)) return;
  const agencyCode = requireUserAgency(user);
  const internalId = await getInternalId(visibleId, agencyCode);
  if (!internalId) return;
  const userCtx = await resolveUserContext(user?.sub, agencyCode);
  const [rows] = await pool.query(
    `SELECT COALESCE(
              ${USER_DISPLAY_NAME_SQL},
              NULLIF(JSON_UNQUOTE(JSON_EXTRACT(ai.detalles, '$.actorDisplayName')), 'null')
            ) AS actor
     FROM auditoria_incidente ai
     LEFT JOIN usuarios u
       ON u.ID_Usuario = ai.usuarios_id
      AND UPPER(u.ID_Agencia) = UPPER(ai.Id_agencia)
     WHERE ai.incidentes_id = ?
       AND ${AUDIT_STAMP_SQL} > ?
       AND NOT (ai.usuarios_id <=> ?)
     ORDER BY ai.fecha DESC
     LIMIT 1`,
    [internalId, base, userCtx.userId],
  );
  if (!rows.length) return;
  const actor = String(rows[0].actor || '').trim() || 'Otro usuario';
  throw new HttpError(
    409,
    `${actor} modificó este incidente mientras usted lo editaba. Sus cambios no se guardaron: cierre la pestaña del incidente y ábralo de nuevo para ver la versión actual.`,
  );
}

async function loadAuditLogs(visibleId) {
  const internalId = await getInternalId(visibleId);
  if (!internalId) return [];
  const [rows] = await pool.query(
    `SELECT a.id_transaccion_incidentes AS id, a.accion AS action,
            a.Numero_de_Cambios AS changes, a.detalles AS details_json, a.fecha AS timestamp,
            a.usuarios_id AS user_id
     FROM auditoria_incidente a
     INNER JOIN incidentes i ON i.ID_incidente = a.incidentes_id
     WHERE a.incidentes_id = ?
       AND a.fecha >= i.FechaHora
     ORDER BY a.fecha ASC, a.id_transaccion_incidentes ASC`,
    [internalId],
  );
  return rows;
}

async function emailAllowed(recipients, agencyCode = null) {
  const ph = recipients.map(() => '?').join(',');
  const params = recipients.map((e) => e.toLowerCase());
  let agencyClause = '';
  if (agencyCode) {
    agencyClause = ' AND UPPER(ID_Agencia) = ?';
    params.push(normalizeAgencyCode(agencyCode));
  }
  const [rows] = await pool.query(
    `SELECT DISTINCT LOWER(Correo) AS email FROM correosincidentes
     WHERE LOWER(Correo) IN (${ph})
       AND COALESCE(NULLIF(estado, ''), 'Activo') = 'Activo'
       ${agencyClause}`,
    params,
  );
  return new Set(rows.map((r) => r.email));
}

module.exports = {
  getInternalId,
  listIncidents,
  getIncident,
  createIncident,
  updateIncident,
  reopenIncident,
  deleteIncident,
  writeAudit,
  getEditVersion,
  assertNoConcurrentEdit,
  loadAuditLogs,
  emailAllowed,
  mapIncidentRow,
  latestLocationForIncident,
  fetchIncidentRows,
  hydrateIncidents,
  loadComments,
  loadLatestComment,
  loadCommentHistory,
  loadStatusHistory,
  mapPriorityFromGi,
  mapStatusFromGi,
  locationChannelToGi,
  locationChannelFromGi,
  plainCommentText,
};

import crypto from 'crypto';
import PDFDocument from 'pdfkit';

/**
 * Normalize MyEduRide Gate API Base URL so admins can paste either:
 *  - https://myeduride.com
 *  - https://myeduride.com/api/v1
 *  - https://myeduride.com/api/v1/gate
 *  - http://localhost:3000/api/v1/gate
 */
export function normalizeGateApiBaseUrl(rawUrl?: string | null): string {
  const fallback = process.env.MYEDURIDE_API_URL || 'https://myeduride.com/api/v1/gate';
  const cleaned = String(rawUrl || fallback).trim().replace(/\/+$/, '');
  if (!cleaned) return 'https://myeduride.com/api/v1/gate';
  if (/\/api\/v1\/gate$/i.test(cleaned)) return cleaned;
  if (/\/api\/v1$/i.test(cleaned)) return `${cleaned}/gate`;
  return `${cleaned}/api/v1/gate`;
}

function isRealMyEduRideKey(apiKey?: string | null): boolean {
  const k = String(apiKey || '').trim();
  return k.startsWith('mrd_live_') || k.startsWith('mrd_test_');
}

interface BranchContextHeaders {
  branchId?: number | string;
  branchCode?: string | null;
  schoolName?: string | null;
  address?: string | null;
}

async function myedurideFetch(
  apiUrl: string,
  apiKey: string,
  path: string,
  init: { method?: string; body?: any; timeoutMs?: number; branch?: BranchContextHeaders } = {}
): Promise<{ ok: boolean; status: number; data: any; latencyMs: number }> {
  const base = normalizeGateApiBaseUrl(apiUrl);
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const started = Date.now();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey.trim()}`,
    ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  };

  if (init.branch?.branchId != null) {
    headers['X-External-School-Id'] = `ugbekun_branch_${init.branch.branchId}`;
  }
  if (init.branch?.branchCode) {
    headers['X-External-School-Code'] = String(init.branch.branchCode).trim();
  }
  if (init.branch?.schoolName) {
    headers['X-External-School-Name'] = String(init.branch.schoolName).trim();
  }
  if (init.branch?.address) {
    headers['X-External-School-Address'] = String(init.branch.address).trim();
  }

  const res = await fetch(url, {
    method: init.method || 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 8000),
  });

  const latencyMs = Date.now() - started;
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data, latencyMs };
}

/**
 * In-memory / persisted cache for branch MyEduRide API configurations,
 * live gate access logs, and bus transit telemetry.
 */
const branchConfigs: Record<number, any> = {};
const branchGateLogs: Record<number, any[]> = {};
const branchBusFleets: Record<number, any[]> = {};
const branchStudentTransports: Record<number, any> = {};

export interface FleetBus {
  id: string;
  busCode: string;
  vehicleModel: string;
  plateNumber: string;
  capacity: number;
  driverName: string;
  driverPhone: string;
  driverLicense: string;
  attendantName: string;
  attendantPhone: string;
  routeName: string;
  routeCode: string;
  morningDeparture: string;
  afternoonDeparture: string;
  currentLocation: string;
  speedKmH: number;
  fuelLevel: number;
  status: 'IN_TRANSIT' | 'ARRIVED' | 'IDLE' | 'MAINTENANCE';
  studentsAssigned: number;
  studentsOnboard: number;
  stops: Array<{
    id: number;
    name: string;
    landmark: string;
    time: string;
    students: number;
    status: 'PASSED' | 'CURRENT' | 'PENDING';
  }>;
}

export interface GateLogEntry {
  id: string;
  personId: number | null;
  personName: string;
  personType: 'STUDENT' | 'STAFF' | 'PARENT_VISITOR' | 'GUEST';
  identifierCode: string;
  direction: 'ENTRY' | 'EXIT';
  gateLocation: string;
  status: 'VERIFIED' | 'FLAGGED' | 'DENIED';
  authorizedGuardian?: string;
  pickupPassCode?: string | null;
  verifiedBy: string;
  verifiedAt: string;
  notes?: string;
}

// Default seed data for school bus fleet & routes
export function getInitialFleet(branchCode = 'SCH'): FleetBus[] {
  return [
    {
      id: 'BUS-01',
      busCode: `${branchCode}-BUS-01`,
      vehicleModel: 'Toyota Coaster (32-Seater Luxury)',
      plateNumber: 'EPE-482-AZ',
      capacity: 32,
      driverName: 'Mr. Monday Utomi',
      driverPhone: '+234 803 456 7890',
      driverLicense: 'DL-LAG-2024-8821',
      attendantName: 'Mrs. Grace Okon',
      attendantPhone: '+234 812 345 6789',
      routeName: 'Route A: Ikeja → Maryland → Ojota → Campus',
      routeCode: 'RT-IKJ',
      morningDeparture: '06:45 AM',
      afternoonDeparture: '03:15 PM',
      currentLocation: 'Maryland Junction / Ikorodu Rd',
      speedKmH: 42,
      fuelLevel: 85,
      status: 'IN_TRANSIT',
      studentsAssigned: 28,
      studentsOnboard: 24,
      stops: [
        { id: 1, name: 'Ikeja Bus Terminal', landmark: 'Under Bridge', time: '06:50 AM', students: 8, status: 'PASSED' },
        { id: 2, name: 'Maryland Mall Waypoint', landmark: 'Opposite Mall Gate', time: '07:10 AM', students: 10, status: 'PASSED' },
        { id: 3, name: 'Ojota Interchange', landmark: 'Pedestrian Bridge', time: '07:25 AM', students: 6, status: 'CURRENT' },
        { id: 4, name: 'Campus Bus Bay', landmark: 'Main Entrance Gate', time: '07:45 AM', students: 4, status: 'PENDING' },
      ]
    },
    {
      id: 'BUS-02',
      busCode: `${branchCode}-BUS-02`,
      vehicleModel: 'Toyota HiAce (18-Seater Executive)',
      plateNumber: 'KJA-319-XA',
      capacity: 18,
      driverName: 'Mr. Usman Garba',
      driverPhone: '+234 802 987 6543',
      driverLicense: 'DL-LAG-2025-4102',
      attendantName: 'Mr. Peter Obi',
      attendantPhone: '+234 809 876 5432',
      routeName: 'Route B: Lekki Phase 1 → VI → Ikoyi → Campus',
      routeCode: 'RT-LEK',
      morningDeparture: '06:40 AM',
      afternoonDeparture: '03:30 PM',
      currentLocation: 'Campus Bus Bay',
      speedKmH: 0,
      fuelLevel: 92,
      status: 'ARRIVED',
      studentsAssigned: 16,
      studentsOnboard: 0,
      stops: [
        { id: 1, name: 'Lekki Admiralty Way', landmark: 'Circle Mall', time: '06:45 AM', students: 6, status: 'PASSED' },
        { id: 2, name: 'Victoria Island Express', landmark: 'Eko Hotel Roundabout', time: '07:05 AM', students: 5, status: 'PASSED' },
        { id: 3, name: 'Ikoyi Awolowo Road', landmark: 'Standard Chartered', time: '07:20 AM', students: 5, status: 'PASSED' },
        { id: 4, name: 'Campus Bus Bay', landmark: 'Main Entrance Gate', time: '07:35 AM', students: 0, status: 'PASSED' },
      ]
    },
    {
      id: 'BUS-03',
      busCode: `${branchCode}-BUS-03`,
      vehicleModel: 'Mercedes-Benz Sprinter (22-Seater)',
      plateNumber: 'APP-105-YY',
      capacity: 22,
      driverName: 'Mr. Kelechi Nnamdi',
      driverPhone: '+234 814 567 1234',
      driverLicense: 'DL-LAG-2024-9041',
      attendantName: 'Mrs. Janet Adeyemi',
      attendantPhone: '+234 816 789 0123',
      routeName: 'Route C: Surulere → Yaba → Shomolu → Campus',
      routeCode: 'RT-SUR',
      morningDeparture: '07:00 AM',
      afternoonDeparture: '03:15 PM',
      currentLocation: 'Campus Garage Bay 3',
      speedKmH: 0,
      fuelLevel: 78,
      status: 'IDLE',
      studentsAssigned: 19,
      studentsOnboard: 0,
      stops: [
        { id: 1, name: 'National Stadium Surulere', landmark: 'Gate 2 Entrance', time: '07:00 AM', students: 7, status: 'PENDING' },
        { id: 2, name: 'Yaba Tech Junction', landmark: 'Commercial Avenue', time: '07:15 AM', students: 6, status: 'PENDING' },
        { id: 3, name: 'Shomolu Pedro Road', landmark: 'Palmgrove Bus Stop', time: '07:30 AM', students: 6, status: 'PENDING' },
        { id: 4, name: 'Campus Bus Bay', landmark: 'Main Entrance Gate', time: '07:45 AM', students: 0, status: 'PENDING' },
      ]
    }
  ];
}

export function getInitialGateLogs(): GateLogEntry[] {
  const now = new Date();
  return [
    {
      id: 'SCAN-801',
      personId: 4413,
      personName: 'Chinedu Joseph Okafor',
      personType: 'STUDENT',
      identifierCode: 'UG-2026-001',
      direction: 'ENTRY',
      gateLocation: 'Main Front Turnstile Gate 1',
      status: 'VERIFIED',
      authorizedGuardian: 'Mr. Okafor (Father) • Pass #9482',
      verifiedBy: 'Turnstile Scanner #01',
      verifiedAt: new Date(now.getTime() - 25 * 60000).toISOString(),
      notes: 'Morning biometric check-in. Clean scan.'
    },
    {
      id: 'SCAN-802',
      personId: 104,
      personName: 'Mrs. Victoria Adams',
      personType: 'STAFF',
      identifierCode: 'STF-104',
      direction: 'ENTRY',
      gateLocation: 'Staff Gate 2 Turnstile',
      status: 'VERIFIED',
      authorizedGuardian: 'Teacher Staff ID Verified',
      verifiedBy: 'Staff Turnstile #02',
      verifiedAt: new Date(now.getTime() - 35 * 60000).toISOString(),
      notes: 'Senior Secondary Mathematics Teacher.'
    },
    {
      id: 'SCAN-803',
      personId: 4419,
      personName: 'Amina Abubakar Bello',
      personType: 'STUDENT',
      identifierCode: 'UG-2026-002',
      direction: 'ENTRY',
      gateLocation: 'Main Front Turnstile Gate 1',
      status: 'VERIFIED',
      authorizedGuardian: 'Mrs. Bello (Mother) • Pass #3184',
      verifiedBy: 'Turnstile Scanner #01',
      verifiedAt: new Date(now.getTime() - 15 * 60000).toISOString(),
      notes: 'Bus Route A dropoff.'
    },
    {
      id: 'SCAN-804',
      personId: 4423,
      personName: 'David Oluwaseun Adeleke',
      personType: 'STUDENT',
      identifierCode: 'UG-2026-003',
      direction: 'ENTRY',
      gateLocation: 'Main Front Turnstile Gate 1',
      status: 'FLAGGED',
      authorizedGuardian: 'Unverified Escort • Flagged for Inspection',
      verifiedBy: 'Security Duty Officer',
      verifiedAt: new Date(now.getTime() - 8 * 60000).toISOString(),
      notes: 'Late arrival beyond 08:00 AM curfew. Requires security clearance.'
    },
    {
      id: 'SCAN-805',
      personId: null,
      personName: 'Chief Emmanuel Nwosu',
      personType: 'PARENT_VISITOR',
      identifierCode: 'VIS-9912',
      direction: 'ENTRY',
      gateLocation: 'Visitor Reception Turnstile',
      status: 'VERIFIED',
      authorizedGuardian: 'PTA Executive Meeting Visitor Pass',
      verifiedBy: 'Reception Desk Biometrics',
      verifiedAt: new Date(now.getTime() - 5 * 60000).toISOString(),
      notes: 'Scheduled meeting with Principal at 09:00 AM.'
    }
  ];
}

/**
 * 1. Get or initialize branch MyEduRide API config
 */
export async function getMyEduRideConfig(prisma: any, branchId: number | string) {
  const bId = parseInt(branchId as string, 10);
  if (branchConfigs[bId]) {
    return {
      ...branchConfigs[bId],
      apiUrl: process.env.MYEDURIDE_API_URL || branchConfigs[bId].apiUrl,
      apiKey: process.env.MYEDURIDE_API_KEY || branchConfigs[bId].apiKey,
      webhookSecret: process.env.MYEDURIDE_WEBHOOK_SECRET || branchConfigs[bId].webhookSecret,
      isConnected: process.env.MYEDURIDE_ENABLED !== 'false',
    };
  }

  // Fetch branch code from DB
  const branch = await prisma.branch.findUnique({
    where: { id: bId },
    select: { id: true, name: true, code: true, email: true, address: true }
  });

  const branchCode = branch?.code || `SCH-${bId}`;
  const initialConfig = {
    branchId: bId,
    branchCode,
    schoolName: branch?.name || 'Ugbekun International Academy',
    address: branch?.address || null,
    apiUrl: normalizeGateApiBaseUrl(process.env.MYEDURIDE_API_URL || 'https://myeduride.com/api/v1/gate'),
    apiKey: process.env.MYEDURIDE_API_KEY || '',
    webhookSecret: process.env.MYEDURIDE_WEBHOOK_SECRET || '',
    isConnected: Boolean(process.env.MYEDURIDE_API_KEY && process.env.MYEDURIDE_ENABLED !== 'false'),
    lastPingAt: new Date().toISOString(),
    lastSyncedAt: new Date().toISOString(),
    syncedStudentsCount: 0,
    activeBusesCount: 3,
    autoSyncRoster: true,
    smsAlertsEnabled: true,
  };

  branchConfigs[bId] = initialConfig;
  return initialConfig;
}

/**
 * 2. Save branch MyEduRide API config
 */
export async function saveMyEduRideConfig(prisma: any, branchId: number | string, updateData: any) {
  const bId = parseInt(branchId as string, 10);
  const current = await getMyEduRideConfig(prisma, bId);

  const { apiUrl: _apiUrl, apiKey: _apiKey, webhookSecret: _webhookSecret, ...safeUpdate } = updateData || {};
  const updated = {
    ...current,
    ...safeUpdate,
    apiUrl: process.env.MYEDURIDE_API_URL || current.apiUrl,
    apiKey: process.env.MYEDURIDE_API_KEY || current.apiKey,
    webhookSecret: process.env.MYEDURIDE_WEBHOOK_SECRET || current.webhookSecret,
    branchId: bId,
    lastPingAt: new Date().toISOString()
  };

  branchConfigs[bId] = updated;
  return updated;
}

/**
 * 3. Ping / Test Connection handshake with live MyEduRide Gate API v1
 */
export async function testMyEduRideConnection({
  apiUrl,
  apiKey,
  branchId,
  branchCode,
  schoolName,
  address,
}: {
  apiUrl?: string;
  apiKey?: string;
  branchId?: number | string;
  branchCode?: string;
  schoolName?: string;
  address?: string | null;
}) {
  const resolvedUrl = normalizeGateApiBaseUrl(apiUrl);
  const resolvedKey = String(apiKey || process.env.MYEDURIDE_API_KEY || '').trim();

  if (!resolvedKey) {
    return {
      success: false,
      status: 'DISCONNECTED',
      latencyMs: 0,
      message: 'No MyEduRide API key configured. Add your Super Admin-issued mrd_live_* key in Super Admin → Global Settings.',
      capabilities: [],
    };
  }

  try {
    const result = await myedurideFetch(resolvedUrl, resolvedKey, '/status', {
      timeoutMs: 6000,
      branch: { branchId, branchCode, schoolName, address },
    });
    if (result.ok && result.data?.ok) {
      const d = result.data.data || {};
      const credits = d.gate_credits || {};
      return {
        success: true,
        status: 'CONNECTED',
        latencyMs: result.latencyMs,
        message: `Connected to live MyEduRide Gate API (${result.latencyMs}ms) — School: ${d.school?.name || branchCode || 'Linked'} • Gate Credits: ${credits.remaining_units ?? '—'} units.`,
        school: d.school || null,
        gateDay: d.gate_day || null,
        gateCredits: credits,
        environment: d.api_key?.environment || (resolvedKey.startsWith('mrd_test_') ? 'test' : 'live'),
        scopes: d.api_key?.scopes || [],
        capabilities: ['GATE_SCAN', 'GATE_CREDITS', 'ROSTER_SYNC', 'VISITORS', 'HMAC_WEBHOOKS'],
      };
    }

    const errMsg = result.data?.error?.message || result.data?.message || `HTTP ${result.status}`;
    return {
      success: false,
      status: 'ERROR',
      latencyMs: result.latencyMs,
      message: `MyEduRide API rejected handshake (${result.status}): ${errMsg}`,
      capabilities: [],
    };
  } catch (err: any) {
    return {
      success: false,
      status: 'UNREACHABLE',
      latencyMs: 0,
      message: `Could not reach MyEduRide Gate API at ${resolvedUrl}: ${err?.message || 'Network timeout'}`,
      capabilities: [],
    };
  }
}

/**
 * 4. Sync Students & Guardians from Ugbekun DB to live MyEduRide Gate API (/roster/sync)
 */
export async function syncStudentsToMyEduRide(prisma: any, branchId: number | string) {
  const bId = parseInt(branchId as string, 10);

  // Fetch active students for this branch with parent info, active ID card, and current class
  const students = await prisma.student.findMany({
    where: {
      active: true,
      ...(bId ? { branchId: bId } : {}),
    },
    include: {
      parent: {
        select: {
          id: true,
          fatherName: true,
          motherName: true,
          mobileno: true,
          email: true,
          photo: true,
        },
      },
      idCards: {
        where: { status: 'active' },
        orderBy: { issuedAt: 'desc' },
        take: 1,
        select: { cardNumber: true, verifyToken: true },
      },
      enrolls: {
        orderBy: { id: 'desc' },
        take: 1,
        include: { class: { select: { name: true } } },
      },
    },
    take: 500,
  });

  const rosterPayload = students.map((st: any) => {
    const activeCard = st.idCards?.[0];
    const className = st.enrolls?.[0]?.class?.name || null;
    const regNo = st.registerNo || activeCard?.cardNumber || `UG-${st.id}`;
    return {
      external_id: st.id,
      student_id_number: regNo,
      first_name: st.firstName || 'Student',
      last_name: st.lastName || '-',
      full_name: `${st.firstName || ''} ${st.lastName || ''}`.trim(),
      class_name: className,
      photo_url: st.photo || null,
      qr_code_data: activeCard?.verifyToken || st.idCardToken || regNo,
      is_active: st.active !== false,
      guardian: {
        father_name: st.parent?.fatherName || null,
        mother_name: st.parent?.motherName || null,
        primary_phone: st.parent?.mobileno || st.mobileno || null,
        email: st.parent?.email || st.email || null,
        pickup_pass_code: `PASS-${(st.id % 9000) + 1000}`,
      },
    };
  });

  const config = await getMyEduRideConfig(prisma, bId);

  if (!isRealMyEduRideKey(config.apiKey)) {
    return {
      success: false,
      syncedCount: 0,
      timestamp: new Date().toISOString(),
      message: 'No live MyEduRide API key configured (expected mrd_live_* or mrd_test_*). Configure it in Super Admin → Global Settings first.',
    };
  }

  const res = await myedurideFetch(config.apiUrl, config.apiKey, '/roster/sync', {
    method: 'POST',
    body: { students: rosterPayload },
    timeoutMs: 25000,
    branch: {
      branchId: bId,
      branchCode: config.branchCode,
      schoolName: config.schoolName,
      address: config.address,
    },
  });

  if (!res.ok || !res.data?.ok) {
    const errMsg = res.data?.error?.message || res.data?.message || `HTTP ${res.status}`;
    return {
      success: false,
      syncedCount: 0,
      timestamp: new Date().toISOString(),
      message: `MyEduRide roster sync failed: ${errMsg}`,
    };
  }

  const syncData = res.data.data || {};
  const syncedCount = syncData.synced_count ?? rosterPayload.length;
  config.syncedStudentsCount = syncedCount;
  config.lastSyncedAt = new Date().toISOString();
  branchConfigs[bId] = config;

  return {
    success: true,
    liveSynced: true,
    syncedCount,
    createdCount: syncData.created_count ?? 0,
    updatedCount: syncData.updated_count ?? 0,
    errorCount: syncData.error_count ?? 0,
    timestamp: config.lastSyncedAt,
    message: `Synchronized ${syncedCount} students (${syncData.created_count ?? 0} new, ${syncData.updated_count ?? 0} updated) to MyEduRide Gate API.`,
  };
}

/**
 * 5. Get Transport & Gate Overview statistics (includes live Gate Credit Units from MyEduRide)
 */
export async function getTransportOverview(prisma: any, branchId: number | string) {
  const bId = parseInt(branchId as string, 10);
  const config = await getMyEduRideConfig(prisma, bId);

  if (!branchGateLogs[bId]) {
    branchGateLogs[bId] = [];
  }
  if (!branchBusFleets[bId]) {
    branchBusFleets[bId] = [];
  }

  let liveStatus: any = null;
  if (isRealMyEduRideKey(config.apiKey)) {
    try {
      const statusRes = await myedurideFetch(config.apiUrl, config.apiKey, '/status', {
        timeoutMs: 4500,
        branch: {
          branchId: bId,
          branchCode: config.branchCode,
          schoolName: config.schoolName,
          address: config.address,
        },
      });
      if (statusRes.ok && statusRes.data?.ok) {
        liveStatus = statusRes.data.data;
        config.isConnected = true;
        config.lastPingAt = new Date().toISOString();
      }
    } catch {
      // Keep graceful degradation if MyEduRide is temporarily unreachable
    }
  }

  const logs = branchGateLogs[bId];
  const fleet = branchBusFleets[bId];

  const totalEntriesToday = logs.filter((l) => l.direction === 'ENTRY').length;
  const totalExitsToday = logs.filter((l) => l.direction === 'EXIT').length;
  const flaggedIncidents = logs.filter((l) => l.status === 'FLAGGED').length;
  const busesInTransit = fleet.filter((b) => b.status === 'IN_TRANSIT').length;

  const studentsCount = await prisma.student.count({
    where: { active: true, ...(bId ? { branchId: bId } : {}) },
  });

  return {
    config: {
      ...config,
      apiUrl: normalizeGateApiBaseUrl(config.apiUrl),
      apiKey: config.apiKey ? `${String(config.apiKey).slice(0, 12)}••••` : '',
      webhookSecret: config.webhookSecret ? '••••••••' : '',
      credentialsManagedGlobally: true,
    },
    metrics: {
      activeBuses: fleet.length,
      busesInTransit,
      totalEntriesToday,
      totalExitsToday,
      flaggedIncidents,
      totalStudentsEnrolled: studentsCount,
      syncedStudentsCount: config.syncedStudentsCount || studentsCount,
      apiHealth: liveStatus ? 'ONLINE_ACTIVE' : config.isConnected ? 'CONFIGURED' : 'OFFLINE',
      lastSyncedAt: config.lastSyncedAt,
      gateCredits: liveStatus?.gate_credits || null,
      gateDay: liveStatus?.gate_day || null,
      linkedSchoolName: liveStatus?.school?.name || null,
    },
  };
}

/**
 * 6. Get Bus Fleet & Live GPS Tracking
 */
export async function getBusFleet(prisma: any, branchId: number | string) {
  const bId = parseInt(branchId as string, 10);
  const config = await getMyEduRideConfig(prisma, bId);

  if (!branchBusFleets[bId]) {
    branchBusFleets[bId] = [];
  }

  return branchBusFleets[bId];
}

/**
 * 7. Get Gate Access Logs (pulls live logs from MyEduRide /activity-logs when connected)
 */
export async function getGateLogs(prisma: any, branchId: number | string, { role, status, direction, search, limit = 50 }: any) {
  const bId = parseInt(branchId as string, 10);
  if (!branchGateLogs[bId]) {
    branchGateLogs[bId] = [];
  }

  const config = await getMyEduRideConfig(prisma, bId);
  let logs: GateLogEntry[] = [...branchGateLogs[bId]];

  if (isRealMyEduRideKey(config.apiKey)) {
    try {
      const res = await myedurideFetch(
        config.apiUrl,
        config.apiKey,
        `/activity-logs?limit=${Math.min(Math.max(Number(limit) || 50, 1), 200)}`,
        {
          timeoutMs: 5000,
          branch: {
            branchId: bId,
            branchCode: config.branchCode,
            schoolName: config.schoolName,
            address: config.address,
          },
        }
      );
      if (res.ok && res.data?.ok && Array.isArray(res.data?.data?.logs)) {
        const remoteLogs: GateLogEntry[] = res.data.data.logs.map((row: any) => {
          const action = String(row.action_type || row.action || '').toLowerCase();
          const isExit = action.includes('out') || action.includes('depart') || action.includes('exit');
          const isStaff = action.includes('clock') || Boolean(row.details?.staff_profile_id);
          const isVisitor = Boolean(row.details?.visitor_id);
          return {
            id: String(row.id),
            personId: null,
            personName:
              row.details?.student_name ||
              row.details?.staff_name ||
              row.details?.visitor_name ||
              row.actor_name ||
              'Gate Record',
            personType: isVisitor ? 'GUEST' : isStaff ? 'STAFF' : 'STUDENT',
            identifierCode: String(row.student_id || row.details?.staff_profile_id || row.details?.visitor_id || 'GATE').slice(0, 12),
            direction: isExit ? 'EXIT' : 'ENTRY',
            gateLocation: row.details?.location_name || 'MyEduRide Smart Gate',
            status: 'VERIFIED',
            authorizedGuardian: row.pickup_person_name || (isStaff ? 'School Staff' : 'Verified via MyEduRide'),
            pickupPassCode: null,
            verifiedBy: row.actor_name || 'MyEduRide Gate',
            verifiedAt: row.created_at || new Date().toISOString(),
            notes: `Live MyEduRide Gate log (${action || 'scan'})`,
          };
        });
        const seen = new Set(remoteLogs.map((r) => r.id));
        logs = [...remoteLogs, ...logs.filter((l) => !seen.has(l.id))];
      }
    } catch {
      // Fallback to local logs if MyEduRide is unreachable
    }
  }

  if (role && role !== 'ALL') {
    logs = logs.filter((l) => l.personType === role);
  }
  if (status && status !== 'ALL') {
    logs = logs.filter((l) => l.status === status);
  }
  if (direction && direction !== 'ALL') {
    logs = logs.filter((l) => l.direction === direction);
  }
  if (search) {
    const q = search.toLowerCase();
    logs = logs.filter(
      (l) =>
        l.personName.toLowerCase().includes(q) ||
        l.identifierCode.toLowerCase().includes(q) ||
        l.gateLocation.toLowerCase().includes(q) ||
        (l.authorizedGuardian && l.authorizedGuardian.toLowerCase().includes(q))
    );
  }

  return logs.slice(0, limit);
}

/**
 * Helper: Record student attendance in Ugbekun DB when a gate arrival is verified
 */
async function markUgbekunStudentAttendance(prisma: any, student: any, branchId: number, isLate: boolean) {
  try {
    if (!student?.id) return;
    const latestEnroll = await prisma.enroll.findFirst({
      where: { studentId: student.id },
      orderBy: { id: 'desc' },
      select: { classId: true, sectionId: true, sessionId: true },
    });
    if (!latestEnroll?.classId || !latestEnroll?.sessionId) return;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const existing = await prisma.attendance.findFirst({
      where: {
        studentId: student.id,
        branchId,
        attendanceDate: { gte: todayStart, lte: todayEnd },
      },
      select: { id: true },
    });

    if (!existing) {
      await prisma.attendance.create({
        data: {
          studentId: student.id,
          classId: latestEnroll.classId,
          sectionId: latestEnroll.sectionId || 0,
          sessionId: latestEnroll.sessionId,
          branchId,
          attendanceDate: new Date(),
          status: isLate ? 'Late' : 'Present',
          remark: 'Recorded via MyEduRide Smart Gate',
        },
      });
    }
  } catch (err) {
    console.warn('[MYEDURIDE] Failed to mirror attendance in Ugbekun:', err);
  }
}

/**
 * 8. Process Live QR/RFID Gate Turnstile Scan via MyEduRide Gate API v1 (/scan -> /accept)
 */
export async function processGateScan(
  prisma: any,
  branchId: number | string,
  { code, direction = 'ENTRY', gateLocation = 'Main Front Turnstile Gate 1', verifiedBy = 'Turnstile Scanner' }: any
) {
  const bId = parseInt(branchId as string, 10);
  if (!branchGateLogs[bId]) {
    branchGateLogs[bId] = [];
  }

  const cleanCode = String(code || '').trim();
  const config = await getMyEduRideConfig(prisma, bId);

  // Resolve matching Ugbekun student (by registerNo, idCardToken, active IdCard verifyToken/cardNumber, or numeric id)
  const student = await prisma.student.findFirst({
    where: {
      ...(bId ? { branchId: bId } : {}),
      OR: [
        { registerNo: cleanCode },
        { idCardToken: cleanCode },
        { idCards: { some: { OR: [{ verifyToken: cleanCode }, { cardNumber: cleanCode }] } } },
        ...(!isNaN(parseInt(cleanCode, 10)) ? [{ id: parseInt(cleanCode, 10) }] : []),
      ],
    },
    include: {
      parent: true,
      branch: true,
    },
  });

  // Live MyEduRide Gate API v1 scan + accept flow
  let liveGateCredits: any = null;
  let liveGateWarning: string | null = null;
  let liveActionType: 'arrival' | 'departure' = direction === 'EXIT' ? 'departure' : 'arrival';
  let liveIsLate = false;
  let liveScanVerified = false;

  if (isRealMyEduRideKey(config.apiKey)) {
    const branchHeaders = {
      branchId: bId,
      branchCode: config.branchCode,
      schoolName: config.schoolName,
      address: config.address,
    };
    const scanRes = await myedurideFetch(config.apiUrl, config.apiKey, '/scan', {
      method: 'POST',
      body: { scan_data: cleanCode },
      timeoutMs: 8000,
      branch: branchHeaders,
    });

    if (!scanRes.ok || !scanRes.data?.ok) {
      const errMsg = scanRes.data?.error?.message || scanRes.data?.message || `MyEduRide scan failed (${scanRes.status})`;
      return {
        success: false,
        message: errMsg,
        code: scanRes.data?.error?.code || 'myeduride_scan_failed',
      };
    }

    const scanData = scanRes.data.data || {};
    if (!scanData.action_allowed && scanData.action_block_reason) {
      liveGateWarning = scanData.action_block_reason;
    }

    const acceptPayload: any = {
      person_type: scanData.entity_type === 'staff' ? 'staff' : 'student',
      type: liveActionType,
      gate_label: gateLocation,
      pickup_person_name: student?.parent?.fatherName || student?.parent?.motherName || null,
      pickup_person_phone: student?.parent?.mobileno || null,
    };
    if (scanData.entity_type === 'staff') {
      acceptPayload.staff_profile_id = scanData.staff?.staff_profile_id;
    } else {
      acceptPayload.student_id = scanData.student?.id;
    }

    const acceptRes = await myedurideFetch(config.apiUrl, config.apiKey, '/accept', {
      method: 'POST',
      body: acceptPayload,
      timeoutMs: 8000,
      branch: branchHeaders,
    });

    if (!acceptRes.ok || !acceptRes.data?.ok) {
      const errMsg = acceptRes.data?.error?.message || acceptRes.data?.message || `MyEduRide accept failed (${acceptRes.status})`;
      return {
        success: false,
        message: errMsg,
        code: acceptRes.data?.error?.code || 'myeduride_accept_failed',
        gateCredits: acceptRes.data?.error?.details || scanData.gate_credits || null,
      };
    }

    const acceptData = acceptRes.data.data || {};
    liveGateCredits = acceptData.gate_credits || null;
    liveIsLate = Boolean(acceptData.attendance?.is_late);
    liveScanVerified = true;
  }

  const scanId = `SCAN-${Math.floor(1000 + Math.random() * 9000)}`;
  const now = new Date();

  let newLog: GateLogEntry;
  if (student) {
    const parentName = student.parent?.fatherName || student.parent?.motherName || 'Verified Guardian';
    const pickupPass = `PASS-${(student.id % 9000) + 1000}`;

    if (direction === 'ENTRY') {
      void markUgbekunStudentAttendance(prisma, student, bId, liveIsLate);
    }

    newLog = {
      id: scanId,
      personId: student.id,
      personName: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
      personType: 'STUDENT',
      identifierCode: student.registerNo || `UG-${student.id}`,
      direction,
      gateLocation,
      status: liveGateWarning ? 'FLAGGED' : 'VERIFIED',
      authorizedGuardian: `${parentName} • Pass #${pickupPass}`,
      pickupPassCode: pickupPass,
      verifiedBy: liveScanVerified ? 'MyEduRide Live Gate API' : verifiedBy,
      verifiedAt: now.toISOString(),
      notes: liveScanVerified
        ? `Verified via MyEduRide Gate API (${liveGateCredits?.units_deducted ?? 0} unit deducted, ${liveGateCredits?.remaining_units ?? '—'} remaining).`
        : `Verified student ${direction.toLowerCase()} via local turnstile scanner.`,
    };
  } else {
    const isStaff = cleanCode.toUpperCase().startsWith('STF');
    newLog = {
      id: scanId,
      personId: null,
      personName: isStaff ? `Staff Member (${cleanCode})` : `Visitor (${cleanCode})`,
      personType: isStaff ? 'STAFF' : 'GUEST',
      identifierCode: cleanCode || 'GUEST-SCAN',
      direction,
      gateLocation,
      status: 'VERIFIED',
      authorizedGuardian: isStaff ? 'School Staff Authorized' : 'Guest Pass Verified',
      pickupPassCode: null,
      verifiedBy: liveScanVerified ? 'MyEduRide Live Gate API' : verifiedBy,
      verifiedAt: now.toISOString(),
      notes: `${isStaff ? 'Staff' : 'Guest'} turnstile ${direction.toLowerCase()} recorded.`,
    };
  }

  branchGateLogs[bId].unshift(newLog);

  return {
    success: true,
    liveSynced: liveScanVerified,
    gateCredits: liveGateCredits,
    log: newLog,
    studentDetails: student
      ? {
          id: student.id,
          name: `${student.firstName || ''} ${student.lastName || ''}`.trim(),
          registerNo: student.registerNo,
          photo: student.photo,
          parentName: student.parent?.fatherName || student.parent?.motherName || 'Registered Parent',
          parentPhone: student.parent?.mobileno || student.mobileno || '—',
          pickupPassCode: newLog.pickupPassCode,
        }
      : null,
  };
}

/**
 * 12. Verify & Process Incoming MyEduRide HMAC-SHA256 Webhook Events
 */
export async function handleMyEduRideWebhook(
  prisma: any,
  rawBody: string,
  headers: Record<string, any>,
  branchIdHint?: number | null
) {
  const secret = String(process.env.MYEDURIDE_WEBHOOK_SECRET || '').trim();
  const signature = String(headers['x-myeduride-signature'] || '').trim();
  const timestamp = String(headers['x-myeduride-timestamp'] || '').trim();
  const eventType = String(headers['x-myeduride-event'] || '').trim();

  if (secret) {
    if (!signature || !timestamp) {
      return { ok: false, status: 401, message: 'Missing MyEduRide webhook signature headers.' };
    }
    const ageSec = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (isNaN(ageSec) || ageSec > 300) {
      return { ok: false, status: 401, message: 'Webhook timestamp expired or invalid.' };
    }
    const expected =
      'sha256=' +
      crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.${rawBody}`)
        .digest('hex');

    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, status: 401, message: 'Invalid MyEduRide webhook signature.' };
    }
  }

  let payload: any = {};
  try {
    payload = JSON.parse(rawBody || '{}');
  } catch {
    return { ok: false, status: 400, message: 'Invalid JSON webhook body.' };
  }

  const event = eventType || payload.event || 'unknown';
  const data = payload.data || {};

  // Resolve target branch
  let bId = branchIdHint ? Number(branchIdHint) : null;
  let matchedStudent: any = null;

  if (data.student_id_number) {
    matchedStudent = await prisma.student.findFirst({
      where: {
        registerNo: String(data.student_id_number),
        ...(bId ? { branchId: bId } : {}),
      },
      include: { parent: true },
    });
    if (matchedStudent?.branchId && !bId) bId = matchedStudent.branchId;
  }

  if (bId) {
    if (!branchGateLogs[bId]) branchGateLogs[bId] = [];
    if (event === 'gate.student.checked_in' && matchedStudent) {
      await markUgbekunStudentAttendance(prisma, matchedStudent, bId, Boolean(data.is_late));
    }

    if (event.startsWith('gate.student.') || event.startsWith('gate.staff.') || event.startsWith('gate.visitor.')) {
      const isExit = event.endsWith('checked_out') || event.endsWith('clocked_out') || event.endsWith('departed');
      branchGateLogs[bId].unshift({
        id: String(data.attendance_id || data.visitor_id || `WH-${Date.now()}`),
        personId: matchedStudent?.id || null,
        personName: data.student_name || data.staff_name || data.full_name || 'Gate Event',
        personType: event.startsWith('gate.staff.') ? 'STAFF' : event.startsWith('gate.visitor.') ? 'GUEST' : 'STUDENT',
        identifierCode: data.student_id_number || data.badge_number || 'WEBHOOK',
        direction: isExit ? 'EXIT' : 'ENTRY',
        gateLocation: data.gate_label || 'MyEduRide Smart Gate',
        status: 'VERIFIED',
        authorizedGuardian: data.pickup_person_name || 'MyEduRide Webhook',
        pickupPassCode: null,
        verifiedBy: 'MyEduRide Webhook',
        verifiedAt: data.timestamp || data.entry_time || data.exit_time || new Date().toISOString(),
        notes: `Received ${event} via signed webhook`,
      });
    }
  }

  return { ok: true, status: 200, event, branchId: bId, attendanceMirrored: Boolean(matchedStudent) };
}

/**
 * 9. Update Student Bus Boarding Manifest Status
 */
export async function updateStudentBoarding(
  prisma: any,
  branchId: number | string,
  { studentId, busId, status = 'BOARDED_MORNING' }: any
) {
  const bId = parseInt(branchId as string, 10);
  if (!branchBusFleets[bId]) {
    branchBusFleets[bId] = getInitialFleet('SCH');
  }

  // Simulated parent SMS dispatch
  const student = await prisma.student.findUnique({
    where: { id: parseInt(studentId, 10) },
    include: { parent: true }
  });

  const studentName = student ? `${student.firstName} ${student.lastName}` : 'Student';
  const parentPhone = student?.parent?.mobileno || '+234 800 000 0000';

  return {
    success: true,
    studentId,
    busId,
    status,
    timestamp: new Date().toISOString(),
    smsDispatched: true,
    smsSummary: `SMS Alert dispatched to ${parentPhone}: "${studentName} has ${status === 'BOARDED_MORNING' ? 'boarded school bus' : status === 'ARRIVED_SCHOOL' ? 'arrived safely at school' : 'been dropped off at home'}."`
  };
}

/**
 * 10. Export Gate Logs CSV
 */
export function exportGateLogsCsv(logs: any[], schoolName = 'Ugbekun Schools'): string {
  const headers = [
    'Scan ID',
    'Person Name',
    'Role Type',
    'Identifier Code',
    'Direction',
    'Gate Location',
    'Status',
    'Authorized Guardian / Pass',
    'Verified At',
    'Notes'
  ];

  const escapeCsv = (val: any) => {
    const s = val == null ? '' : String(val);
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };

  const rows = logs.map((l: any) => [
    l.id,
    escapeCsv(l.personName),
    l.personType,
    escapeCsv(l.identifierCode),
    l.direction,
    escapeCsv(l.gateLocation),
    l.status,
    escapeCsv(l.authorizedGuardian || '—'),
    new Date(l.verifiedAt).toLocaleString(),
    escapeCsv(l.notes || '')
  ]);

  const summary = [
    `"${schoolName.toUpperCase()} • MYEDURIDE GATE ACCESS & TURNSTILE AUDIT LOG"`,
    `"Generated At: ${new Date().toUTCString()}"`,
    `"Total Gate Scans Exported: ${logs.length}"`,
    ''
  ];

  return summary.join('\n') + headers.join(',') + '\n' + rows.map((r: any) => r.join(',')).join('\n');
}

/**
 * 11. Export Gate Logs PDF
 */
export function exportGateLogsPdf(logs: any[], schoolName = 'Ugbekun International Academy'): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 36,
        info: {
          Title: 'MyEduRide Gate Access & Turnstile Audit Log',
          Author: 'MyEduRide Logistics Engine'
        }
      });

      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const navyColor = '#0891b2'; // cyan/teal for MyEduRide
      const darkColor = '#0f172a';
      const greenColor = '#15803d';
      const redColor = '#b91c1c';

      // Top Header Banner
      doc.rect(36, 36, 523, 60).fill(navyColor);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(15).text(schoolName.toUpperCase(), 48, 46);
      doc
        .font('Helvetica')
        .fontSize(9)
        .fillColor('#ecfeff')
        .text('MYEDURIDE SMART GATE ACCESS & TURNSTILE AUDIT LOG', 48, 64)
        .text(`Audit Date: ${new Date().toLocaleDateString('en-US', { dateStyle: 'medium' })}`, 350, 64, {
          align: 'right',
          width: 195
        });

      let yPos = 110;

      // Table Header Bar
      const tableHeaders = [
        { label: 'SCAN ID', x: 42, w: 55 },
        { label: 'PERSON NAME', x: 100, w: 140 },
        { label: 'ROLE', x: 245, w: 50 },
        { label: 'CODE', x: 300, w: 60 },
        { label: 'DIR', x: 365, w: 35 },
        { label: 'TIME', x: 405, w: 60 },
        { label: 'STATUS', x: 470, w: 75 }
      ];

      doc.rect(36, yPos, 523, 18).fill('#0e7490');
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5);
      tableHeaders.forEach((th) => {
        doc.text(th.label, th.x, yPos + 5, { width: th.w });
      });

      yPos += 18;

      // Table Rows
      logs.forEach((log: any, index: number) => {
        if (yPos > 740) {
          doc.addPage();
          yPos = 36;

          doc.rect(36, yPos, 523, 18).fill('#0e7490');
          doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5);
          tableHeaders.forEach((th) => {
            doc.text(th.label, th.x, yPos + 5, { width: th.w });
          });
          yPos += 18;
        }

        const rowHeight = 16;
        if (index % 2 === 1) {
          doc.rect(36, yPos, 523, rowHeight).fill('#f0fdfa');
        }

        doc.font('Helvetica').fontSize(7.5).fillColor(darkColor);
        doc.text(log.id, 42, yPos + 4, { width: 55 });
        doc.font('Helvetica-Bold').text(log.personName, 100, yPos + 4, { width: 140, ellipsis: true });
        doc.font('Helvetica').text(log.personType, 245, yPos + 4);
        doc.text(log.identifierCode, 300, yPos + 4);

        doc.fillColor(log.direction === 'ENTRY' ? greenColor : '#2563eb');
        doc.font('Helvetica-Bold').text(log.direction, 365, yPos + 4);

        doc.fillColor(darkColor).font('Helvetica');
        doc.text(new Date(log.verifiedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }), 405, yPos + 4);

        doc.fillColor(log.status === 'VERIFIED' ? greenColor : redColor);
        doc.font('Helvetica-Bold').text(log.status, 470, yPos + 4);

        yPos += rowHeight;
      });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = {
  getMyEduRideConfig,
  saveMyEduRideConfig,
  testMyEduRideConnection,
  syncStudentsToMyEduRide,
  getTransportOverview,
  getBusFleet,
  getGateLogs,
  processGateScan,
  updateStudentBoarding,
  exportGateLogsCsv,
  exportGateLogsPdf,
  handleMyEduRideWebhook,
  normalizeGateApiBaseUrl
};

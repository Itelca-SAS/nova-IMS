import {
  Component,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  signal,
  WritableSignal,
  computed,
  inject,
  OnDestroy,
  OnInit,
  AfterViewInit,
  effect,
  untracked,
  NgZone,
  ViewChild,
  ElementRef,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import {
  ReactiveFormsModule,
  FormBuilder,
  Validators,
  FormArray,
  FormGroup,
  AbstractControl,
  ValidationErrors,
} from '@angular/forms';
import {
  Incident,
  IncidentStatus,
  IncidentPriority,
  VehicleRole,
  InvolvedPerson,
  InvolvedPlace,
  InvolvedVehicle,
  Person,
  DocumentTypeOption,
  joinPersonName,
  splitPersonName,
  ColombiaDepartment,
  ColombiaMunicipality,
  CatalogOption,
  isVisibleInActiveViews,
  incidentMatchesCatalogStatus,
  catalogStatusToUiStatus,
  incidentIdSortKey,
  isForwardStatusTransition,
} from '../../models/incident.model';
import {
  isCsjMedidasWorkflow,
  medidasTabHint,
  shouldNavigateToMedidasTab,
  isCsjStatusChoiceAllowed,
  requiresMedidasBeforeClose,
  getCsjStatusDisabledReason,
  statusOptionLabel,
  isEventoPonal,
  type GestionSnapshot,
} from '../../utils/medidas-permissions';
import { Subscription, of, firstValueFrom } from 'rxjs';
import {
  catchError,
  debounceTime,
  distinctUntilChanged,
  filter,
  switchMap,
  tap,
} from 'rxjs/operators';
import { NotificationService } from '../../services/notification.service';
import { IncidentLeaveGuardService } from '../../services/incident-leave-guard.service';
import { ConfigurationService } from '../../services/configuration.service';
import { LocationRequestService, LocationData } from '../../services/location-request.service';
import { IncidentService } from '../../services/incident.service';
import { AuthService } from '../../services/auth.service';
import { PermissionService } from '../../services/permission.service';
import { PersonService } from '../../services/person.service';
import { ColombiaGeoService } from '../../services/colombia-geo.service';
import { AuditClientService } from '../../services/audit-client.service';
import { ProfilePhotoService } from '../../services/profile-photo.service';
import { HttpClient } from '@angular/common/http';
import { IncidentEmailModalComponent } from '../incident-email-modal/incident-email-modal.component';
import { MedidasComponent } from '../medidas/medidas.component';
import { SearchSelectComponent } from '../search-select/search-select.component';
import { createMapPin, isGoogleMapsLoaded, MapPin } from '../../utils/google-maps-legacy';
import {
  LOCATION_SEARCH_MIN_CHARS,
  LOCATION_SUGGEST_BLUR_MS,
  LOCATION_SUGGEST_DEBOUNCE_MS,
  PlacePredictionItem,
  geocodeColombia,
  newPlacesSessionToken,
  pickColombiaGeocodeResult,
  resolveLocationSuggestion,
  searchColombiaPlaces,
  suggestionFallbackQuery,
} from '../../utils/incident-location-search';
import { loadGoogleMaps } from '../../utils/google-maps-loader';
import {
  displayCommentBody,
  formatNoteForDisplay,
  IncidentNoteEntry,
  buildCommentHistoryView,
  noteAuthorInitials,
  enrichCommentAuthors,
  resolveHistoryAuthor,
  countReiteracionNotes,
  parseDmyDateTime,
} from '../../utils/incident-notes';
import { AuditLog } from '../../models/admin.model';
import { splitLabelColon, splitParenSuffix, textAfterMarker } from '../../utils/text-match';
import {
  IncidentLocationCoordSync,
  geoCatalogNamesLooselyEqual,
  hasValidIncidentCoords,
  parseIncidentCoords,
  shouldApplyIncomingGpsLocation,
} from '../../utils/incident-location-coords';
import {
  clampLatLngToColombia,
  clampMapZoomAfterCountryFit,
  colombiaMapViewportOptions,
  fitMapToColombia,
  IMS_COORD,
  IMS_COLOMBIA_OVERVIEW_CENTER,
  IMS_MAP_ZOOM,
  roundCoord,
  toLocalColombianPhone,
} from '../../utils/ims-geo.constants';

export interface LeaveConfirmChangeItem {
  label: string;
  detail?: string;
}

@Component({
  selector: 'app-incident-list',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, IncidentEmailModalComponent, MedidasComponent, SearchSelectComponent],
  templateUrl: './incident-list.component.html',
  styleUrls: ['./incident-list.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IncidentListComponent implements OnInit, AfterViewInit, OnDestroy {
  @ViewChild(MedidasComponent) medidasPanel?: MedidasComponent;
  @ViewChild('agregarComentarioField') agregarComentarioField?: ElementRef<HTMLTextAreaElement>;
  @ViewChild('incidentListPanel') incidentListPanel?: ElementRef<HTMLElement>;

  private readonly platePattern = /^[A-Za-z0-9-]{5,8}$/;

  private readonly validateOptionalPlate = (control: AbstractControl): ValidationErrors | null => {
    const value = String(control.value ?? '').trim();
    if (!value) return null;
    return this.platePattern.test(value) ? null : { pattern: true };
  };

  private isVehicleRowFilled(group: FormGroup): boolean {
    const plate = String(group.get('plate')?.value || '').trim();
    const role = String(group.get('role')?.value || '').trim();
    const hasCatalog =
      !!String(group.get('make')?.value || '').trim() ||
      !!String(group.get('model')?.value || '').trim() ||
      !!String(group.get('color')?.value || '').trim() ||
      !!String(group.get('details')?.value || '').trim();
    return !!(plate || role || hasCatalog);
  }

  private inferDocumentType(documentId: string): string {
    const id = String(documentId || '').trim();
    if (!id) return '';
    if (/[A-Za-z]/.test(id)) return 'PA';
    const digits = id.replace(/\D/g, '');
    if (digits.length >= 6 && digits.length <= 11) return 'CC';
    return '';
  }

  private resolveDocumentType(person: Person): string {
    const raw = String(person.documentType || '').trim();
    if (raw) {
      const byCode = this.documentTypes().find((d) => d.code === raw);
      if (byCode) return byCode.code;
      const byName = this.documentTypes().find((d) => d.name.toLowerCase() === raw.toLowerCase());
      if (byName) return byName.code;
      return raw;
    }
    return this.inferDocumentType(person.documentId);
  }
  private readonly vehicleLookupTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly vehicleLastLookupPlate = new Map<number, string>();
  private readonly vehicleLookupNotified = new Set<string>();
  private readonly personLookupTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly personLastLookupKey = new Map<number, string>();
  private readonly personLookupNotified = new Set<string>();
  private personRowSeq = 0;
  private placeDeptSubs: Subscription[] = [];
  private readonly fb = inject(FormBuilder);
  private readonly notificationService = inject(NotificationService);
  private readonly incidentLeaveGuard = inject(IncidentLeaveGuardService);
  private readonly configService = inject(ConfigurationService);
  private readonly locationService = inject(LocationRequestService);

  private readonly validateOptionalPhone = (control: AbstractControl): ValidationErrors | null => {
    const raw = String(control.value ?? '').trim();
    if (!raw) return null;
    if (!/^[0-9+ ]+$/.test(raw)) return { phoneChars: true };
    return this.locationService.validateColombianPhone(raw).valid ? null : { phoneFormat: true };
  };

  private readonly incidentService = inject(IncidentService);
  private readonly authService = inject(AuthService);
  readonly permissionService = inject(PermissionService);
  private readonly profilePhotoService = inject(ProfilePhotoService);
  private readonly ngZone = inject(NgZone);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly colombiaGeo = inject(ColombiaGeoService);
  private readonly http = inject(HttpClient);
  private readonly auditClient = inject(AuditClientService);
  private incidentSaveInFlight = false;
  private hydratingIncidentForm = false;
  private userEditedSinceHydrate = false;
  private readonly incidentFieldsDirty = signal(false);
  private hydrateLookupTimer: ReturnType<typeof setTimeout> | null = null;
  private involvedPaintTimer: ReturnType<typeof setTimeout> | null = null;
  private trustedIncidentCoords: { lat: number; lng: number } | null = null;
  private trustedLocationText = '';
  private trustedExpedientePeople: InvolvedPerson[] = [];
  private trustedInvolvedPlaces: InvolvedPlace[] = [];
  private trustedInvolvedVehicles: InvolvedVehicle[] = [];
  private trustedRelatedIncidentId: string | null = null;
  private locationFieldsEditedByUser = false;

  openIncidentTabs = signal<Incident[]>([]);
  showNewIncidentTab = signal(false);
  activeTabId = signal<string | null>(null);
  detailTab = signal<'detalle' | 'medidas'>('detalle');
  mapReady = signal(false);
  mapsError = signal<string | null>(null);
  selectedIncidentTypeName = signal<string | null>(null);
  isProtocolVisible = signal(true);
  newIncidentFormState = signal<Partial<Incident> | null>(null);
  readonly MAX_TABS = 5;
  readonly catalogEmptyHints = {
    statuses: 'No hay estados disponibles para su agencia. Contacte al administrador del sistema.',
    origins: 'No hay orígenes disponibles para su agencia. Contacte al administrador del sistema.',
    municipalities:
      'No hay municipios disponibles para este departamento. Contacte al administrador del sistema.',
  } as const;

  emailModalIncident = signal<Incident | null>(null);
  incidentPhoneDigitsHint = signal(false);
  personContactDigitsHint = signal<Record<number, boolean>>({});
  placeContactDigitsHint = signal<Record<number, boolean>>({});

  canNotify(): boolean {
    return this.permissionService.canNotify();
  }

  canCreate(): boolean {
    return this.permissionService.canModuleAction('Incidentes', 'create');
  }

  canEdit(): boolean {
    return this.permissionService.canModuleAction('Incidentes', 'edit');
  }

  canViewIncident(): boolean {
    return this.permissionService.canViewIncident('Incidentes');
  }

  leaveConfirmOpen = signal(false);
  medidasPendingChanges = signal(false);
  leaveConfirmForNewTab = signal(false);
  leaveExitConfirmStep = signal(false);
  leaveConfirmChanges = signal<LeaveConfirmChangeItem[]>([]);
  updateConfirmOpen = signal(false);
  reopenDialogOpen = signal(false);
  reopenReason = signal('');
  reopenStatus = signal('');
  reopenInFlight = signal(false);
  private pendingLeaveAction: (() => void) | null = null;
  private leaveAfterSave = false;
  commentsHistory = signal<IncidentNoteEntry[]>([]);
  readonly formatNoteHeader = formatNoteForDisplay;
  readonly commentAuthorInitials = noteAuthorInitials;

  private map: google.maps.Map | null = null;
  private marker: MapPin | null = null;
  private geocoder: google.maps.Geocoder | null = null;
  private locationAreaPinnedByUser = false;
  locationSuggestions = signal<PlacePredictionItem[]>([]);
  locationSuggestOpen = signal(false);
  locationSuggestActive = signal(-1);
  private locationSuggestSub: Subscription | undefined;
  private locationSuggestSeq = 0;
  private placesSessionToken: google.maps.places.AutocompleteSessionToken | null = null;
  private locationBlurTimer: ReturnType<typeof setTimeout> | null = null;

  private typeSub: Subscription | undefined;
  private phoneSub: Subscription | undefined;
  private statusSub: Subscription | undefined;
  private formDirtySub: Subscription | undefined;
  private skipStatusNav = false;
  private lastIncidentTypeName: string | null = null;
  private lastTypeDefaultPriority: IncidentPriority | null = null;
  private priorityManuallyOverridden = false;
  private incidentDeptSub: Subscription | undefined;
  private locationTextSub: Subscription | undefined;
  private readonly locationCoordSync = new IncidentLocationCoordSync();
  private formSyncEpoch = 0;
  private syncedFormFingerprint: { incidentId: string; fp: string } | null = null;
  private formSyncStableTimer: ReturnType<typeof setTimeout> | null = null;
  private medidasEngaged = false;

  incidents = this.incidentService.incidents;
  auditLogs = this.configService.auditLogs;
  filterText = signal('');
  filterStatus = signal('');
  readonly listPageSizeMin = 5;
  readonly listPageSizeMax = 30;
  listPageSize = signal(15);
  listCurrentPage = signal(1);
  priorities: IncidentPriority[] = ['Baja', 'Media', 'Alta', 'Crítica'];
  incidentTypes = this.configService.incidentTypes;
  personRoles = signal<CatalogOption[]>([]);
  judgeCargos = signal<CatalogOption[]>([]);
  genders = signal<CatalogOption[]>([]);
  documentTypes = signal<DocumentTypeOption[]>([]);
  placeRoles = signal<CatalogOption[]>([]);
  origins = signal<CatalogOption[]>([]);
  originsLoaded = signal(false);
  incidentStatuses = signal<CatalogOption[]>([]);
  incidentStatusesLoaded = signal(false);
  allowedStatuses = signal<string[]>([]);
  workflowGestion = signal<GestionSnapshot | null>(null);
  currentIncidentUiStatus = signal('');
  placeMunicipalities = signal<Map<number, ColombiaMunicipality[]>>(new Map());
  departments = signal<ColombiaDepartment[]>([]);
  incidentMunicipalities = signal<ColombiaMunicipality[]>([]);
  incidentMunicipalitiesLoaded = signal(false);
  placeMunicipalitiesLoaded = signal<Map<number, boolean>>(new Map());
  involvedListsEpoch = signal(0);
  vehicleRoles = signal<CatalogOption[]>([]);
  readonly personService = inject(PersonService);

  incidentForm = this.fb.group({
    event_id: ['', Validators.required],
    priority_id: ['', Validators.required],
    status: ['', Validators.required],
    origin: ['', Validators.required],
    phone: ['', this.validateOptionalPhone],
    location: ['', Validators.required],
    departmentId: ['' as string | number | null],
    municipalityId: ['' as string | number | null],
    lat: [null as number | null, Validators.required],
    lng: [null as number | null, Validators.required],
    agregarComentario: [''],
    type: [''],
    priority: ['' as IncidentPriority],
    locationPhoneNumber: [{ value: '', disabled: true }],
    involvedPeople: this.fb.array([]),
    involvedPlaces: this.fb.array([]),
    involvedVehicles: this.fb.array([]),
  });

  constructor() {
    effect(() => {
      if (this.locationService.triggerNewIncident()) {
        this.showNewIncidentTab.set(true);
        this.setActiveTab('new');
        this.locationService.clearNewIncidentTrigger();
      }
    });

    effect(() => {
      const pendingId = this.incidentService.pendingOpenIncidentId();
      const view = this.authService.currentView();
      if (!pendingId || view !== 'incidents') return;
      const incident = this.incidents().find((i) => i.id === pendingId);
      if (!incident) return;
      this.openIncidentTab(incident);
      this.incidentService.clearPendingOpenIncident();
    });

    effect(() => {
      const locationData = this.locationService.locationReceived();
      if (!locationData) return;

      if (!this.shouldApplyIncomingLocation(locationData)) {
        this.locationService.clearLocation();
        this.notificationService.addNotification(
          'Ubicación omitida',
          'Llegó una ubicación GPS de otro contacto; no se aplicó sobre el formulario actual.',
        );
        return;
      }

      const lat = roundCoord(locationData.lat);
      const lng = roundCoord(locationData.lng);

      this.showNewIncidentTab.set(true);
      this.setActiveTab('new');

      setTimeout(() => {
        this.applyReceivedLocation(locationData, lat, lng).catch(() => void 0);
      }, 150);

      this.locationService.clearLocation();
      this.notificationService.addNotification(
        'Ubicación recibida',
        'Complete el formulario y pulse Guardar para registrar el incidente en activos.',
      );
    });

    effect(() => {
      this.auditLogs();
      this.cdr.markForCheck();
    });

    effect(() => {
      const loading = this.incidentService.isLoading();
      const rows = this.filteredIncidents().length;
      this.filterText();
      this.filterStatus();
      if (!loading && rows > 0 && !this.activeTabId()) {
        queueMicrotask(() => this.recalcListPageSize());
      }
    });

    effect(() => {
      this.activeTabId();
      if (!this.activeTabId()) {
        queueMicrotask(() => this.recalcListPageSize());
      }
    });

    effect(() => {
      const tabId = this.activeTabId();
      untracked(() => {
        this.destroyMap();
        this.detailTab.set('detalle');

        const agency = this.sessionAgency();
        this.loadOrigins(agency);

        if (tabId === 'new') {
          this.setupStatusDropdownForNew(agency);
          const pendingPhone = this.locationService.pendingPhone();
          const savedState = this.newIncidentFormState();

          if (pendingPhone) {
            this.resetFormForNewIncident();
            setTimeout(() => {
              this.applyPhoneFromLocationRequest(pendingPhone);
              this.locationService.clearPendingPhone();
            }, 0);
          } else if (savedState) {
            this.populateFormWithState(savedState);
          } else {
            this.resetFormForNewIncident();
          }

          setTimeout(() => this.initMap(), 0);
        } else if (tabId) {
          const incident = this.resolveIncidentForTab(tabId);
          if (incident) {
            this.setupStatusDropdownForEdit(agency, incident.status);
            this.populateFormWithState(incident);
            this.refreshIncidentFromServer(incident.id);
            this.refreshWorkflowGestion(incident.id);
            if (shouldNavigateToMedidasTab(String(incident.status ?? ''))) {
              this.applyDetailTab('medidas');
            }
            setTimeout(() => {
              const parsed =
                parseIncidentCoords(
                  this.incidentForm.get('lat')?.value,
                  this.incidentForm.get('lng')?.value,
                ) ??
                this.trustedIncidentCoords ??
                parseIncidentCoords(incident.lat, incident.lng);
              void this.initMap(parsed?.lat, parsed?.lng).finally(() => {
                this.restoreHydratedIncidentFields();
                this.scheduleFormSyncAfterStable(incident.id);
              });
            }, 0);
          }
        }
      });
    });
  }

  private formEditVersion: number | null = null;

  private bumpFormSyncEpoch(): void {
    this.formSyncEpoch += 1;
  }

  private normalizeCatalogId(value: unknown): string {
    const raw = String(value ?? '').trim();
    const match = /(\d+)/.exec(raw);
    return match ? match[1] : raw;
  }

  private incidentTypeKeyFromForm(eventId: unknown): string {
    const name = String(eventId ?? '').trim();
    const selected = this.incidentTypes().find((t) => t.name === name);
    return this.normalizeCatalogId(selected?.id ?? name);
  }

  private incidentTypeKeyFromIncident(incident: Incident): string {
    const byTypeName = incident.type
      ? this.incidentTypes().find((t) => t.name === incident.type)?.id
      : undefined;
    return this.normalizeCatalogId(
      byTypeName ?? incident.incident_type_id ?? incident.event_id,
    );
  }

  private normalizeOptionalId(value: unknown): number | null {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  private normalizeLocationPhoneCompare(value: unknown): string {
    const resolved = this.resolveLocationPhoneForSave(value);
    if (!resolved || resolved === 'N/A') return '';
    return toLocalColombianPhone(resolved);
  }

  private coordsMatch(
    formLat: unknown,
    formLng: unknown,
    savedLat: unknown,
    savedLng: unknown,
  ): boolean {
    const formOk = hasValidIncidentCoords(formLat, formLng);
    const savedOk = hasValidIncidentCoords(savedLat, savedLng);
    if (!formOk && !savedOk) return true;
    if (!formOk || !savedOk) return false;
    return (
      Math.abs(roundCoord(Number(formLat)) - roundCoord(Number(savedLat))) <=
        IMS_COORD.nullEpsilon &&
      Math.abs(roundCoord(Number(formLng)) - roundCoord(Number(savedLng))) <=
        IMS_COORD.nullEpsilon
    );
  }

  private buildFormPersistenceFingerprint(): string {
    const form = this.incidentForm.getRawValue();
    return JSON.stringify({
      status: catalogStatusToUiStatus(String(form.status ?? '').trim()),
      typeKey: String(form.event_id ?? '').trim().toLowerCase(),
      priority: this.resolveFormPriority(form),
      origin: String(form.origin ?? '').trim(),
      phone: this.normalizePhone(String(form.phone ?? '')),
      location: String(form.location ?? '').trim(),
      lat: hasValidIncidentCoords(form.lat, form.lng) ? roundCoord(Number(form.lat)) : null,
      lng: hasValidIncidentCoords(form.lat, form.lng) ? roundCoord(Number(form.lng)) : null,
      departmentId: this.normalizeOptionalId(form.departmentId),
      municipalityId: this.normalizeOptionalId(form.municipalityId),
      locationPhone: this.normalizeLocationPhoneCompare(form.locationPhoneNumber),
      people: this.involvedPeopleFormSnapshot(),
      places: this.involvedPlacesFormSnapshot(),
      vehicles: this.involvedVehiclesFormSnapshot(),
    });
  }

  private resyncBaselineIfUntouched(): void {
    const tabId = this.activeTabId();
    if (!tabId || tabId === 'new' || this.userEditedSinceHydrate || this.hydratingIncidentForm) {
      return;
    }
    this.markFormSyncedWithServer(tabId);
  }

  private markFormSyncedWithServer(incidentId: string): void {
    this.syncedFormFingerprint = {
      incidentId,
      fp: this.buildFormPersistenceFingerprint(),
    };
    this.incidentFieldsDirty.set(false);
    this.incidentForm.markAsPristine();
  }

  private scheduleFormSyncAfterStable(incidentId: string): void {
    const sync = () => {
      if (this.activeTabId() !== incidentId) return;
      const baseline = this.syncedFormFingerprint;
      if (baseline?.incidentId === incidentId && this.userEditedSinceHydrate) return;
      this.markFormSyncedWithServer(incidentId);
    };
    queueMicrotask(sync);
    for (const delay of [0, 150, 500]) {
      setTimeout(sync, delay);
    }
    if (this.formSyncStableTimer) clearTimeout(this.formSyncStableTimer);
    this.formSyncStableTimer = setTimeout(() => {
      this.formSyncStableTimer = null;
      sync();
    }, 900);
  }

  onIncidentFieldEdited(event: Event): void {
    if (!event.isTrusted || this.locationCoordSync.isPatching()) return;
    if (this.activeTabId() === 'new') return;
    const target = event.target;
    if (!(target instanceof HTMLSelectElement) && !(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) {
      return;
    }
    this.userEditedSinceHydrate = true;
    this.incidentFieldsDirty.set(true);
    if (target instanceof HTMLSelectElement) {
      this.writeSelectValue(target);
    }
    this.cdr.markForCheck();
  }

  private catalogSelectValue(value: unknown): string {
    const id = this.normalizePositiveId(value);
    return id == null ? '' : String(id);
  }

  private writeSelectValue(select: HTMLSelectElement): void {
    const next = select.value;
    const nested = /^(place|person|vehicle)-(\d+)-(.+)$/.exec(select.id);
    let control = this.incidentForm.get(select.id);
    if (nested) {
      const arrayName =
        nested[1] === 'place'
          ? 'involvedPlaces'
          : nested[1] === 'person'
            ? 'involvedPeople'
            : 'involvedVehicles';
      const array = this.incidentForm.get(arrayName);
      const group = array instanceof FormArray ? array.at(Number(nested[2])) : null;
      control = group instanceof FormGroup ? group.get(nested[3]) : null;
    }
    if (!control || String(control.value ?? '') === next) return;
    control.setValue(next);
  }

  private hasFormEditsSinceSync(): boolean {
    const tabId = this.activeTabId();
    if (!tabId || tabId === 'new') return false;
    const baseline = this.syncedFormFingerprint;
    if (!baseline || baseline.incidentId !== tabId) return false;
    return baseline.fp !== this.buildFormPersistenceFingerprint();
  }

  private resolveLocationPhoneForSave(raw: unknown): string {
    const v = typeof raw === 'string' ? raw.trim() : '';
    return v || 'N/A';
  }

  private getLocationSnapshot() {
    const raw = this.incidentForm.getRawValue();
    return {
      location: String(raw.location ?? ''),
      departmentId: this.normalizePositiveId(raw.departmentId),
      municipalityId: this.normalizePositiveId(raw.municipalityId),
    };
  }

  private markLocationCoordsSynced(): void {
    this.locationCoordSync.markSynced(this.getLocationSnapshot());
    const raw = this.incidentForm.getRawValue();
    this.rememberTrustedIncidentCoords(raw.lat, raw.lng, raw.location);
  }

  private shouldApplyIncomingLocation(locationData: LocationData): boolean {
    const incoming = locationData.phoneNumber
      ? toLocalColombianPhone(locationData.phoneNumber)
      : '';
    const formPhone = toLocalColombianPhone(String(this.incidentForm.get('phone')?.value || ''));
    const locPhone = toLocalColombianPhone(
      String(this.incidentForm.getRawValue().locationPhoneNumber ?? ''),
    );
    const pendingPhone = this.locationService.pendingPhone()
      ? toLocalColombianPhone(this.locationService.pendingPhone()!)
      : '';

    return shouldApplyIncomingGpsLocation({
      incomingPhone: incoming,
      formPhone,
      locationPhone: locPhone,
      pendingPhone,
      hasCoords: hasValidIncidentCoords(
        this.incidentForm.get('lat')?.value,
        this.incidentForm.get('lng')?.value,
      ),
      hasAddress: Boolean(String(this.incidentForm.get('location')?.value ?? '').trim()),
    });
  }

  private async prepareIncidentCoordsForSave(): Promise<boolean> {
    const lat = this.incidentForm.get('lat')?.value;
    const lng = this.incidentForm.get('lng')?.value;
    const snapshot = this.getLocationSnapshot();
    if (this.locationCoordSync.isSynced(snapshot) && hasValidIncidentCoords(lat, lng)) {
      return true;
    }

    const address = String(snapshot.location ?? '').trim();
    if (!address) {
      this.notificationService.addNotification(
        'Ubicación incompleta',
        'Indique la dirección de referencia antes de guardar.',
      );
      return false;
    }

    await this.forwardGeocodeAddress(address);
    const nextLat = this.incidentForm.get('lat')?.value;
    const nextLng = this.incidentForm.get('lng')?.value;
    return (
      this.locationCoordSync.isSynced(this.getLocationSnapshot()) &&
      hasValidIncidentCoords(nextLat, nextLng)
    );
  }

  private ensureFormCoords(lat: number, lng: number): void {
    if (hasValidIncidentCoords(this.incidentForm.get('lat')?.value, this.incidentForm.get('lng')?.value)) {
      return;
    }
    this.locationCoordSync.runPatch(() => {
      this.incidentForm.patchValue(
        { lat: roundCoord(lat), lng: roundCoord(lng) },
        { emitEvent: false },
      );
    });
    this.markLocationCoordsSynced();
  }

  private async ensureGeocoderReady(): Promise<void> {
    await this.waitForGoogleMaps();
    this.geocoder ??= new google.maps.Geocoder();
  }

  private async applyReceivedLocation(
    locationData: LocationData,
    lat: number,
    lng: number,
  ): Promise<void> {
    const epoch = this.formSyncEpoch;
    this.locationCoordSync.runPatch(() => {
      const patch: Record<string, unknown> = {
        lat,
        lng,
        origin: this.pickOriginForLocationChannel(locationData.channel),
      };
      if (locationData.phoneNumber) {
        patch['phone'] = locationData.phoneNumber;
      }
      if (locationData.address) {
        patch['location'] = locationData.address;
      }
      this.incidentForm.patchValue(patch, { emitEvent: false });
      if (locationData.phoneNumber) {
        const locationPhoneCtrl = this.incidentForm.get('locationPhoneNumber');
        locationPhoneCtrl?.enable({ emitEvent: false });
        locationPhoneCtrl?.setValue(locationData.phoneNumber, { emitEvent: false });
        locationPhoneCtrl?.disable({ emitEvent: false });
      }
    });
    if (locationData.phoneNumber) {
      this.lookupPersonByPhone(locationData.phoneNumber);
    }
    if (epoch !== this.formSyncEpoch) return;
    await this.syncMapToCoords(lat, lng);
    this.markLocationCoordsSynced();
    await this.ensureGeocoderReady();
    if (epoch !== this.formSyncEpoch) return;
    const addressFromServer = locationData.address?.trim();
    if (addressFromServer) {
      this.locationCoordSync.runPatch(() => {
        this.incidentForm.patchValue({ location: addressFromServer }, { emitEvent: false });
      });
      if (this.geocoder) {
        const { results, status } = await this.geocodeLatLng(this.geocoder, lat, lng);
        if (epoch !== this.formSyncEpoch) return;
        if (status === 'OK' && results?.[0]) {
          await this.applyDepartmentMunicipalityFromGeocode(results[0]);
          if (epoch !== this.formSyncEpoch) return;
          this.markLocationCoordsSynced();
        }
      }
    } else {
      await this.reverseGeocodeFromGps(locationData.lat, locationData.lng, epoch);
    }
    if (epoch !== this.formSyncEpoch) return;
    this.ensureFormCoords(lat, lng);
    await this.syncMapToCoords(lat, lng);
    this.cdr.detectChanges();
  }

  private applyPhoneFromLocationRequest(phone: string): void {
    const local = toLocalColombianPhone(phone);
    this.incidentForm.patchValue({
      phone: local,
      origin:
        this.incidentForm.get('origin')?.value ||
        this.pickOriginForLocationChannel(this.locationService.getLastRequestChannel()),
    });
    const locationPhoneCtrl = this.incidentForm.get('locationPhoneNumber');
    locationPhoneCtrl?.enable({ emitEvent: false });
    locationPhoneCtrl?.setValue(local, { emitEvent: false });
    locationPhoneCtrl?.disable({ emitEvent: false });
    this.lookupPersonByPhone(local);
    this.cdr.detectChanges();
  }

  private lookupPersonByPhone(phone: string): void {
    const local = toLocalColombianPhone(phone);
    if (local.length < 7) return;
    const epoch = this.formSyncEpoch;

    this.personService.lookupByPhone(local).subscribe({
      next: (person) => {
        if (epoch !== this.formSyncEpoch) return;
        this.applyPersonLookupResult(person);
      },
      error: () => void 0,
    });
  }

  private async waitForGoogleMaps(): Promise<boolean> {
    if (isGoogleMapsLoaded()) return true;

    try {
      await loadGoogleMaps();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo cargar Google Maps';
      this.mapsError.set(msg);
      this.cdr.markForCheck();
      return false;
    }

    if (isGoogleMapsLoaded()) return true;

    const deadline = Date.now() + 15000;
    return new Promise((resolve) => {
      const interval = setInterval(() => {
        if (isGoogleMapsLoaded()) {
          clearInterval(interval);
          resolve(true);
          return;
        }
        if (Date.now() > deadline) {
          clearInterval(interval);
          this.mapsError.set(
            'Google Maps no cargó a tiempo. Verifique GOOGLE_MAPS_API_KEY en backend/.env.',
          );
          this.cdr.markForCheck();
          resolve(false);
        }
      }, 200);
    });
  }

  private async initMap(lat?: number, lng?: number) {
    this.mapsError.set(null);
    const mapsOk = await this.waitForGoogleMaps();
    if (!mapsOk) return;
    await this.ensureGeocoderReady();

    const mapEl = document.getElementById('map');
    if (!mapEl) return;
    if (this.map) {
      this.destroyMap();
    }

    const formLat = this.incidentForm.get('lat')?.value;
    const formLng = this.incidentForm.get('lng')?.value;
    const parsed =
      parseIncidentCoords(formLat, formLng) ??
      this.trustedIncidentCoords ??
      parseIncidentCoords(lat, lng);
    const centerLat = parsed?.lat ?? IMS_COLOMBIA_OVERVIEW_CENTER.lat;
    const centerLng = parsed?.lng ?? IMS_COLOMBIA_OVERVIEW_CENTER.lng;
    const hasCoords = !!parsed;

    this.map = new google.maps.Map(mapEl, {
      center: { lat: centerLat, lng: centerLng },
      zoom: hasCoords ? IMS_MAP_ZOOM.incidentForm : IMS_MAP_ZOOM.countryMin,
      mapId: 'DEMO_MAP_ID',
      disableDefaultUI: false,
      mapTypeControl: false,
      streetViewControl: false,
      ...colombiaMapViewportOptions(),
    });

    if (!hasCoords) {
      fitMapToColombia(this.map);
      google.maps.event.addListenerOnce(this.map, 'idle', () => {
        google.maps.event.trigger(this.map!, 'resize');
        fitMapToColombia(this.map!);
        clampMapZoomAfterCountryFit(this.map!);
      });
    }

    const bindMarkerDrag = (pin: google.maps.Marker) => {
      pin.addListener('dragend', () => {
        const pos = pin.getPosition();
        if (!pos) return;
        const clamped = clampLatLngToColombia(pos.lat(), pos.lng());
        pin.setPosition(clamped);
        this.ngZone.run(() => {
          this.locationFieldsEditedByUser = true;
          this.updateFormCoords(clamped.lat, clamped.lng);
          this.reverseGeocode(clamped.lat, clamped.lng);
        });
      });
    };

    if (hasCoords) {
      this.marker = createMapPin({
        map: this.map,
        position: { lat: centerLat, lng: centerLng },
        draggable: true,
        title: 'Ubicación del incidente',
      });
      bindMarkerDrag(this.marker);
    }

    const map = this.map;
    if (!map) return;

    map.addListener('click', (e: google.maps.MapMouseEvent) => {
      if (!e.latLng) return;
      const clamped = clampLatLngToColombia(e.latLng.lat(), e.latLng.lng());
      if (!this.marker) {
        this.marker = createMapPin({
          map,
          position: clamped,
          draggable: true,
          title: 'Ubicación del incidente',
        });
        bindMarkerDrag(this.marker);
      } else {
        this.marker.setPosition(clamped);
      }
      this.ngZone.run(() => {
        this.locationFieldsEditedByUser = true;
        this.updateFormCoords(clamped.lat, clamped.lng);
        this.reverseGeocode(clamped.lat, clamped.lng);
      });
    });

    this.mapReady.set(true);
    this.cdr.markForCheck();
  }

  private ensurePlacesSessionToken(): google.maps.places.AutocompleteSessionToken | undefined {
    this.placesSessionToken ??= newPlacesSessionToken() ?? null;
    return this.placesSessionToken ?? undefined;
  }

  private resetPlacesSessionToken(): void {
    this.placesSessionToken = null;
  }

  private clearLocationSuggestions(): void {
    this.locationSuggestions.set([]);
    this.locationSuggestOpen.set(false);
    this.locationSuggestActive.set(-1);
  }

  private patchLocationLabel(label: string): void {
    const text = label.trim();
    if (!text) return;
    this.locationCoordSync.runPatch(() => {
      this.incidentForm.patchValue({ location: text }, { emitEvent: false });
    });
  }

  private async loadLocationSuggestions(query: string): Promise<void> {
    const trimmed = query.trim();
    if (trimmed.length < LOCATION_SEARCH_MIN_CHARS) {
      this.clearLocationSuggestions();
      return;
    }

    await this.waitForGoogleMaps();
    const seq = ++this.locationSuggestSeq;
    if (!this.geocoder) await this.ensureGeocoder();
    const predictions = await searchColombiaPlaces(
      trimmed,
      this.ensurePlacesSessionToken(),
      this.geocoder,
    );
    if (seq !== this.locationSuggestSeq) return;

    this.ngZone.run(() => {
      this.locationSuggestions.set(predictions);
      this.locationSuggestOpen.set(predictions.length > 0);
      this.locationSuggestActive.set(predictions.length ? 0 : -1);
      this.cdr.markForCheck();
    });
  }

  onLocationFocus(): void {
    if (this.locationSuggestions().length) {
      this.locationSuggestOpen.set(true);
    }
  }

  onLocationBlur(): void {
    if (this.locationBlurTimer) clearTimeout(this.locationBlurTimer);
    this.locationBlurTimer = setTimeout(() => {
      this.locationSuggestOpen.set(false);
      this.cdr.markForCheck();
    }, LOCATION_SUGGEST_BLUR_MS);
  }

  onLocationKeydown(event: KeyboardEvent): void {
    const items = this.locationSuggestions();
    const open = this.locationSuggestOpen() && items.length > 0;
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        this.locationSuggestOpen.set(false);
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!items.length) return;
      event.preventDefault();
      this.locationSuggestOpen.set(true);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = (this.locationSuggestActive() + delta + items.length) % items.length;
      this.locationSuggestActive.set(next);
      return;
    }
    if (event.key !== 'Enter') return;
    if (open) {
      const chosen = items[this.locationSuggestActive()] ?? items[0];
      if (chosen) {
        event.preventDefault();
        void this.selectLocationSuggestion(chosen).catch(() => void 0);
        return;
      }
    }
    event.preventDefault();
    this.locationFieldsEditedByUser = true;
    this.geocodeManualLocation();
  }

  async selectLocationSuggestion(item: PlacePredictionItem): Promise<void> {
    try {
      this.locationFieldsEditedByUser = true;
      this.clearLocationSuggestions();
      const resolved = await resolveLocationSuggestion(item);
      this.resetPlacesSessionToken();
      if (!resolved) {
        const fallback = suggestionFallbackQuery(item);
        if (fallback) await this.forwardGeocodeAddress(fallback);
        return;
      }
      this.patchLocationLabel(resolved.label);
      await this.applyLocationFromGeocode(resolved.lat, resolved.lng, resolved.place);
    } catch {
      this.resetPlacesSessionToken();
    }
  }

  private async syncMapToCoords(lat: number, lng: number, zoom = 17): Promise<void> {
    await this.waitForGoogleMaps();
    if (!this.map) {
      await this.initMap(lat, lng);
      return;
    }
    const map = this.map;
    map.moveCamera({ center: { lat, lng }, zoom });
    google.maps.event.addListenerOnce(map, 'idle', () => {
      if (map.getZoom() !== zoom) map.moveCamera({ center: { lat, lng }, zoom });
    });
    if (this.marker) {
      this.marker.setPosition({ lat, lng });
    } else {
      this.marker = createMapPin({
        map: this.map,
        position: { lat, lng },
        draggable: true,
        title: 'Ubicación del incidente',
      });
    }
  }

  geocodeManualLocation(): void {
    const address = String(this.incidentForm.get('location')?.value || '').trim();
    if (!address) {
      this.notificationService.addNotification(
        'Dirección vacía',
        'Escriba una dirección o referencia antes de buscar.',
      );
      return;
    }
    this.forwardGeocodeAddress(address).catch(() => void 0);
  }

  private async ensureGeocoder(): Promise<google.maps.Geocoder | null> {
    await this.waitForGoogleMaps();
    this.geocoder ??= new google.maps.Geocoder();
    return this.geocoder;
  }

  private async forwardGeocodeAddress(address: string): Promise<void> {
    const epoch = this.formSyncEpoch;
    const geocoder = await this.ensureGeocoder();
    if (epoch !== this.formSyncEpoch || !geocoder) return;

    const { results, status } = await geocodeColombia(geocoder, address);
    if (epoch !== this.formSyncEpoch) return;

    const best = pickColombiaGeocodeResult(results, status);
    if (!best?.geometry?.location) {
      this.ngZone.run(() => {
        this.notificationService.addNotification(
          'Dirección no encontrada',
          'No se encontró esa dirección en Colombia. Revise el texto o marque el punto en el mapa.',
        );
        this.cdr.markForCheck();
      });
      return;
    }

    const loc = best.geometry.location;
    await this.ngZone.run(() => this.applyLocationFromGeocode(loc.lat(), loc.lng(), best));
  }

  private async applyLocationFromGeocode(
    lat: number,
    lng: number,
    geocodeResult?: google.maps.GeocoderResult | google.maps.places.PlaceResult,
  ): Promise<void> {
    const epoch = this.formSyncEpoch;
    this.locationCoordSync.runPatch(() => {
      const address = String(
        geocodeResult && 'formatted_address' in geocodeResult
          ? (geocodeResult.formatted_address ?? '')
          : '',
      ).trim();
      this.incidentForm.patchValue(
        {
          lat: roundCoord(lat),
          lng: roundCoord(lng),
          ...(address ? { location: address } : {}),
        },
        { emitEvent: false },
      );
    });
    this.markLocationCoordsSynced();
    if (geocodeResult) {
      this.locationAreaPinnedByUser = false;
      await this.applyDepartmentMunicipalityFromGeocode(geocodeResult);
      if (epoch !== this.formSyncEpoch) return;
      this.markLocationCoordsSynced();
    }
    this.ensureFormCoords(lat, lng);
    await this.syncMapToCoords(lat, lng);
    if (epoch !== this.formSyncEpoch) return;
    this.markLocationCoordsSynced();
    this.cdr.markForCheck();
  }

  private normalizeGeoName(value: string): string {
    return String(value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/[.,]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private geocodeComponent(
    components: google.maps.GeocoderAddressComponent[],
    ...types: string[]
  ): string {
    for (const type of types) {
      const hit = components.find((c) => c.types.includes(type));
      if (hit?.long_name) return hit.long_name;
    }
    return '';
  }

  private isExactCatalogNameMatch(itemName: string, candidate: string): boolean {
    return Boolean(candidate) && itemName === candidate;
  }

  private catalogPartialMatchScore(itemName: string, candidate: string): number {
    if (!candidate) return 0;
    if (itemName === candidate) return itemName.length + 100;
    if (!geoCatalogNamesLooselyEqual(itemName, candidate)) return 0;
    // Prefer exact city names over longer catalog names that only contain the candidate as a word.
    if (candidate.includes(itemName)) return itemName.length + 10;
    return candidate.length;
  }

  private findBestCatalogMatch<T extends { name: string }>(
    catalog: T[],
    candidates: string[],
  ): T | null {
    let best: { item: T; score: number } | null = null;

    for (const item of catalog) {
      const itemName = this.normalizeGeoName(item.name);
      for (const raw of candidates) {
        const candidate = this.normalizeGeoName(raw);
        if (this.isExactCatalogNameMatch(itemName, candidate)) return item;

        const score = this.catalogPartialMatchScore(itemName, candidate);
        if (score > (best?.score ?? 0)) {
          best = { item, score };
        }
      }
    }

    return best?.item ?? null;
  }

  private parseFormattedAddressSegments(formattedAddress: string): string[] {
    const parts = formattedAddress
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length && this.normalizeGeoName(parts.at(-1)!) === 'COLOMBIA') {
      parts.pop();
    }
    return parts;
  }

  private inferDeptAndCityFromFormattedAddress(
    formattedAddress: string,
    departments: ColombiaDepartment[],
  ): { department: ColombiaDepartment | null; cityCandidate: string } {
    const segments = this.parseFormattedAddressSegments(formattedAddress);
    let department: ColombiaDepartment | null = null;
    let deptIndex = -1;
    let bestScore = 0;

    segments.forEach((segment, index) => {
      const match = this.findBestCatalogMatch(departments, [segment]);
      if (!match) return;
      const score = this.normalizeGeoName(match.name).length;
      if (score > bestScore) {
        bestScore = score;
        department = match;
        deptIndex = index;
      }
    });

    const cityCandidate = deptIndex > 0 ? segments[deptIndex - 1] : '';
    return { department, cityCandidate };
  }

  private matchDepartment(
    departments: ColombiaDepartment[],
    candidates: string[],
  ): ColombiaDepartment | null {
    const normalized = candidates.map((s) => this.normalizeGeoName(s)).filter(Boolean);
    if (normalized.some((c) => c.includes('BOGOTA'))) {
      return departments.find((d) => this.normalizeGeoName(d.name).includes('BOGOTA')) ?? null;
    }
    return this.findBestCatalogMatch(departments, candidates);
  }

  private matchMunicipality(
    municipalities: ColombiaMunicipality[],
    candidates: string[],
  ): ColombiaMunicipality | null {
    const normalized = candidates.map((s) => this.normalizeGeoName(s)).filter(Boolean);
    if (normalized.some((c) => c.includes('BOGOTA'))) {
      return (
        municipalities.find((m) => this.normalizeGeoName(m.name) === 'BOGOTA') ??
        municipalities.find((m) => this.normalizeGeoName(m.name).includes('BOGOTA')) ??
        null
      );
    }
    return this.findBestCatalogMatch(municipalities, candidates);
  }

  private async applyDepartmentMunicipalityFromGeocode(
    result: google.maps.GeocoderResult | google.maps.places.PlaceResult,
  ): Promise<void> {
    const currentDept = this.normalizeOptionalId(this.incidentForm.get('departmentId')?.value);
    const currentMuni = this.normalizeOptionalId(this.incidentForm.get('municipalityId')?.value);
    const keepDept = this.locationAreaPinnedByUser && currentDept != null;
    const keepMuni = this.locationAreaPinnedByUser && currentMuni != null;
    if (keepDept && keepMuni) return;

    const components = result.address_components ?? [];
    const formattedAddress =
      'formatted_address' in result ? String(result.formatted_address ?? '') : '';

    const locality = this.geocodeComponent(
      components,
      'locality',
      'postal_town',
      'administrative_area_level_2',
    );
    const admin1 = this.geocodeComponent(components, 'administrative_area_level_1');

    let departments = this.departments();
    if (!departments.length) {
      await this.loadDepartments();
      departments = this.departments();
    }

    const parsed = formattedAddress
      ? this.inferDeptAndCityFromFormattedAddress(formattedAddress, departments)
      : { department: null, cityCandidate: '' };

    const department =
      parsed.department ??
      this.matchDepartment(departments, [admin1, formattedAddress].filter(Boolean));
    if (!department) return;

    const municipalityCandidates = [locality, parsed.cityCandidate].filter(Boolean);

    try {
      const municipalities = await firstValueFrom(
        this.colombiaGeo.getMunicipalities(department.id),
      );
      this.incidentMunicipalities.set(municipalities);
      const municipality = this.matchMunicipality(municipalities, municipalityCandidates);
      this.locationCoordSync.runPatch(() => {
        this.incidentForm.patchValue(
          {
            departmentId: this.catalogSelectValue(keepDept ? currentDept : department.id),
            municipalityId: this.catalogSelectValue(
              keepMuni ? currentMuni : (municipality?.id ?? null),
            ),
          },
          { emitEvent: false },
        );
      });
    } catch {
      this.incidentMunicipalities.set([]);
    }
  }

  private updateFormCoords(lat: number, lng: number) {
    const clamped = clampLatLngToColombia(lat, lng);
    this.locationCoordSync.runPatch(() => {
      this.incidentForm.patchValue(
        { lat: clamped.lat, lng: clamped.lng },
        { emitEvent: false },
      );
    });
    this.markLocationCoordsSynced();
  }

  private reverseGeocode(lat: number, lng: number) {
    void this.runReverseGeocode(lat, lng, false);
  }

  private reverseGeocodeFromGps(lat: number, lng: number, epoch = this.formSyncEpoch) {
    void this.runReverseGeocode(lat, lng, true, epoch);
  }

  private geocodeLatLng(
    geocoder: google.maps.Geocoder,
    lat: number,
    lng: number,
  ): Promise<{
    results: google.maps.GeocoderResult[] | null;
    status: google.maps.GeocoderStatusString;
  }> {
    return new Promise((resolve) => {
      geocoder.geocode({ location: { lat, lng } }, (results, status) => {
        resolve({ results: results ?? null, status });
      });
    });
  }

  private patchLocationFromReverseGeocode(address: string, fromGpsRequest: boolean): void {
    this.locationCoordSync.runPatch(() => {
      if (fromGpsRequest) {
        this.incidentForm.patchValue({ location: address }, { emitEvent: false });
        return;
      }
      const current = String(this.incidentForm.get('location')?.value || '').trim();
      if (!current) {
        this.incidentForm.patchValue({ location: address }, { emitEvent: false });
      }
    });
  }

  private handleReverseGeocodeResult(
    results: google.maps.GeocoderResult[] | null,
    status: google.maps.GeocoderStatusString,
    fromGpsRequest: boolean,
    epoch = this.formSyncEpoch,
  ): void {
    if (epoch !== this.formSyncEpoch) return;
    if (status !== 'OK' || !results?.[0]) return;

    this.patchLocationFromReverseGeocode(results[0].formatted_address, fromGpsRequest);
    this.applyDepartmentMunicipalityFromGeocode(results[0])
      .then(() => {
        if (epoch !== this.formSyncEpoch) return;
        this.markLocationCoordsSynced();
        const lat = this.incidentForm.get('lat')?.value;
        const lng = this.incidentForm.get('lng')?.value;
        if (hasValidIncidentCoords(lat, lng)) {
          void this.syncMapToCoords(Number(lat), Number(lng));
        }
      })
      .catch(() => void 0);
    this.cdr.markForCheck();
  }

  private async runReverseGeocode(
    lat: number,
    lng: number,
    fromGpsRequest: boolean,
    epoch = this.formSyncEpoch,
  ) {
    try {
      await this.ensureGeocoderReady();
      if (epoch !== this.formSyncEpoch || !this.geocoder) return;

      const { results, status } = await this.geocodeLatLng(this.geocoder, lat, lng);
      if (epoch !== this.formSyncEpoch) return;
      this.ngZone.run(() => {
        this.handleReverseGeocodeResult(results, status, fromGpsRequest, epoch);
      });
    } catch {
    }
  }

  private destroyMap() {
    if (this.map) {
      google.maps.event.clearInstanceListeners(this.map);
      this.map = null;
      this.marker = null;
      this.geocoder = null;
    }
    this.clearLocationSuggestions();
    this.resetPlacesSessionToken();
    this.mapReady.set(false);
  }
  activeIncident = computed(() => {
    const tabId = this.activeTabId();
    if (!tabId || tabId === 'new') return null;
    return this.openIncidentTabs().find((inc) => inc.id === tabId) ?? null;
  });

  incidentAuditLogs = computed(() => {
    const incident = this.activeIncident();
    if (!incident) return [];
    const createdAt = this.parseTimelineDate(String(incident.timestamp ?? ''));
    return this.auditLogs()
      .filter((log) => log.incidentId === incident.id && !this.isCommentOnlyAuditLog(log))
      .filter((log) => {
        if (!createdAt) return true;
        const at = this.parseTimelineDate(String(log.timestamp ?? ''));
        return !at || at.getTime() >= createdAt.getTime() - 2000;
      })
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  });

  private isCommentOnlyAuditLog(log: AuditLog): boolean {
    if (/creaci/i.test(log.action)) return false;
    if (/cambio de estado/i.test(log.action)) return false;
    const details = log.details ?? [];
    if (!details.length) return false;
    return details.every((d) => /comentario/i.test(String(d.field ?? '')));
  }

  formatTimelineTime(timestamp: string | null | undefined): string {
    const raw = String(timestamp ?? '').trim();
    if (!raw) return '';

    const parsed = this.parseTimelineDate(raw);
    if (!parsed) return raw;

    const now = new Date();
    const timeLabel = parsed.toLocaleString('es-CO', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

    if (parsed.toDateString() === now.toDateString()) {
      return `hoy, ${timeLabel}`;
    }

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    if (parsed.toDateString() === yesterday.toDateString()) {
      return `ayer, ${timeLabel}`;
    }

    return parsed.toLocaleString('es-CO', { dateStyle: 'short', timeStyle: 'short' });
  }

  timelineUserInitials(name: string): string {
    return noteAuthorInitials(this.historyAuthorName(name));
  }

  timelineAuthorPhoto(raw: string | null | undefined): string | null {
    // Reactividad cuando cambia la foto del usuario en sesión.
    this.profilePhotoService.photoUrl();

    const value = String(raw ?? '').trim();
    if (!value) return null;

    const current = this.authService.currentUser();
    const normalize = (v: string | undefined | null) => String(v || '').trim().toLowerCase();
    const rawKey = normalize(value);
    const displayName = normalize(this.historyAuthorName(value));

    if (current?.id) {
      const sessionId = normalize(current.id);
      const sessionBare = sessionId.startsWith('ldap:') ? sessionId.slice(5) : sessionId;
      const sessionName = normalize(current.name);
      if (
        rawKey === sessionId ||
        rawKey === sessionBare ||
        rawKey === sessionName ||
        displayName === sessionName
      ) {
        return this.profilePhotoService.getPhotoUrl(current.id);
      }
    }

    const operator = this.configService
      .operators()
      .find(
        (o) =>
          normalize(o.id) === rawKey ||
          normalize(o.username) === rawKey ||
          normalize(o.name) === rawKey ||
          normalize(o.name) === displayName ||
          normalize(o.email) === rawKey,
      );
    return operator?.id ? this.profilePhotoService.getPhotoUrl(operator.id) : null;
  }

  private historyFallbackAuthor(): string {
    return (
      this.activeIncident()?.operator?.trim() ||
      this.authService.currentUser()?.name?.trim() ||
      ''
    );
  }

  historyAuthorName(raw: string | null | undefined): string {
    const value = String(raw ?? '').trim();
    if (value.includes(' ')) return value;

    const current = this.authService.currentUser();
    if (current?.id?.toLowerCase() === value.toLowerCase() && current?.name) {
      return current.name;
    }

    const operator = this.configService
      .operators()
      .find(
        (o) =>
          o.id.toLowerCase() === value.toLowerCase() ||
          o.username?.toLowerCase() === value.toLowerCase(),
      );
    if (operator?.name) return operator.name;

    return resolveHistoryAuthor(raw, this.historyFallbackAuthor());
  }

  auditTimelineKind(log: AuditLog): 'create' | 'status' | 'comment' | 'medidas' | 'gestion' | 'update' {
    if (/creaci/i.test(log.action)) return 'create';
    if (/cambio de estado/i.test(log.action)) return 'status';
    if (/medidas de seguridad/i.test(log.action)) return 'medidas';
    if (/gesti[oó]n oseg|cerrem/i.test(log.action)) return 'gestion';
    if (log.details?.some((d) => /comentario/i.test(d.field))) return 'comment';
    return 'update';
  }

  auditTimelineSummary(log: AuditLog): string {
    const user = this.historyAuthorName(log.user);
    switch (this.auditTimelineKind(log)) {
      case 'create':
        return `${user} creó el incidente`;
      case 'status':
        return `${user} cambió el estado`;
      case 'medidas':
        return `${user} actualizó medidas de seguridad`;
      case 'gestion':
        return `${user} actualizó gestión OSEG/CERREM`;
      case 'comment':
        return `${user} agregó un comentario`;
      default:
        return `${user} actualizó el incidente`;
    }
  }

  auditTimelineFieldChanges(log: AuditLog): { field: string; old: string; new: string }[] {
    const kind = this.auditTimelineKind(log);
    if (kind === 'status' || kind === 'comment') return [];
    return (log.details ?? []).filter((d) => String(d.field || '').trim());
  }

  auditTimelineCommentBody(log: AuditLog): string | null {
    const detail = log.details?.find((d) => /comentario/i.test(d.field));
    if (!detail?.new) return null;
    return this.displayCommentBody(detail.new, this.historyAuthorName(log.user));
  }

  auditTimelineStatusChange(log: AuditLog): { old: string; new: string } | null {
    const detail = log.details?.find((d) => /estado/i.test(d.field));
    if (detail?.new) {
      return {
        old: detail.old?.trim() || '—',
        new: detail.new.trim(),
      };
    }
    const statusTo = textAfterMarker(String(log.action ?? ''), '->');
    if (statusTo !== null && /estado/i.test(log.action)) {
      return { old: 'Nuevo', new: statusTo.trim() };
    }
    return null;
  }

  commentTimelineTime(entry: IncidentNoteEntry): string {
    if (entry.timestamp) {
      return this.formatTimelineTime(entry.timestamp);
    }
    return '';
  }

  readonly displayCommentBody = displayCommentBody;

  private static readonly MERIDIEM_RE = /(a\.\s*m\.|p\.\s*m\.|am|pm)/i;

  private parseTimelineMeridiem(raw: string): 'am' | 'pm' | null {
    const match = IncidentListComponent.MERIDIEM_RE.exec(raw);
    if (!match) return null;
    return match[0].toLowerCase().includes('p') ? 'pm' : 'am';
  }

  private parseTimelineDate(raw: string): Date | null {
    const value = String(raw ?? '').trim();
    if (!value) return null;

    const direct = Date.parse(value);
    if (!Number.isNaN(direct)) return new Date(direct);

    const parsed = parseDmyDateTime(value);
    if (!parsed) return null;

    const meridiem = this.parseTimelineMeridiem(value);
    if (!meridiem) return parsed;

    let hour = parsed.getHours();
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    return new Date(
      parsed.getFullYear(),
      parsed.getMonth(),
      parsed.getDate(),
      hour,
      parsed.getMinutes(),
      parsed.getSeconds(),
    );
  }

  formatLogTime(timestamp: string): string {
    const d = new Date(timestamp);
    if (Number.isNaN(d.getTime())) return timestamp;
    return d.toLocaleString('es-CO', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
  }

  get involvedPeople(): FormArray {
    return this.incidentForm.get('involvedPeople') as FormArray;
  }
  get involvedPlaces(): FormArray {
    return this.incidentForm.get('involvedPlaces') as FormArray;
  }
  get involvedVehicles(): FormArray {
    return this.incidentForm.get('involvedVehicles') as FormArray;
  }

  private async loadDepartments(): Promise<void> {
    try {
      const rows = await this.colombiaGeo.getDepartments();
      this.departments.set(rows);
      this.cdr.markForCheck();
    } catch {
      this.notificationService.addNotification(
        'No se cargó el mapa',
        'No pudimos obtener los departamentos. Verifique la conexión o contacte al administrador.',
      );
    }
  }

  private async refreshIncidentMunicipalities(deptId: number): Promise<void> {
    this.incidentForm.patchValue({ municipalityId: '' }, { emitEvent: false });
    if (!deptId) {
      this.incidentMunicipalities.set([]);
      this.incidentMunicipalitiesLoaded.set(false);
      this.cdr.markForCheck();
      return;
    }
    this.incidentMunicipalitiesLoaded.set(false);
    try {
      const list = await firstValueFrom(this.colombiaGeo.getMunicipalities(deptId));
      this.incidentMunicipalities.set(list);
    } catch {
      this.incidentMunicipalities.set([]);
      this.notificationService.addNotification(
        'Municipios no disponibles',
        'No se pudo cargar la lista de municipios. Intente seleccionar el departamento de nuevo.',
      );
    }
    this.incidentMunicipalitiesLoaded.set(true);
    this.cdr.markForCheck();
  }

  private async loadIncidentMunicipalities(
    departmentId: number | null | undefined,
    municipalityId?: number | null,
  ): Promise<void> {
    const deptId = Number(departmentId);
    if (!deptId) {
      this.incidentMunicipalities.set([]);
      this.incidentMunicipalitiesLoaded.set(false);
      return;
    }
    this.incidentMunicipalitiesLoaded.set(false);
    try {
      const list = await firstValueFrom(this.colombiaGeo.getMunicipalities(deptId));
      this.incidentMunicipalities.set(list);
      if (municipalityId != null && !this.userEditedSinceHydrate) {
        this.incidentForm.patchValue(
          { municipalityId: this.catalogSelectValue(municipalityId) },
          { emitEvent: false },
        );
      }
      this.incidentMunicipalitiesLoaded.set(true);
      this.restoreHydratedIncidentFields();
    } catch {
      this.incidentMunicipalities.set([]);
      this.incidentMunicipalitiesLoaded.set(true);
    }
  }

  private setupIncidentDepartmentFilter(): void {
    this.incidentDeptSub?.unsubscribe();
    const control = this.incidentForm.get('departmentId');
    if (!control) return;
    this.incidentDeptSub = control.valueChanges.pipe(distinctUntilChanged()).subscribe((val) => {
      if (this.hydratingIncidentForm) return;
      this.refreshIncidentMunicipalities(Number(val)).catch(() => void 0);
    });
  }

  private buildPersonGroup(p?: Partial<InvolvedPerson>): FormGroup {
    const split =
      p?.primerNombre || !p?.name
        ? {
            primerNombre: p?.primerNombre ?? '',
            segundoNombre: p?.segundoNombre ?? '',
            primerApellido: p?.primerApellido ?? '',
            segundoApellido: p?.segundoApellido ?? '',
          }
        : splitPersonName(p.name);
    const roleId = this.normalizePositiveId(p?.roleId);
    const cargoId = this.normalizePositiveId(p?.cargoId);
    const group = this.fb.group({
      primerNombre: [split.primerNombre ?? '', Validators.required],
      segundoNombre: [split.segundoNombre ?? ''],
      primerApellido: [split.primerApellido ?? '', Validators.required],
      segundoApellido: [split.segundoApellido ?? ''],
      roleId: [this.catalogSelectValue(roleId), Validators.required],
      cargoId: [this.catalogSelectValue(cargoId)],
      documentType: [p?.documentType ?? '', Validators.required],
      documentId: [p?.documentId ?? '', Validators.required],
      genderId: [this.catalogSelectValue(p?.genderId), Validators.required],
      contact: [p?.contact ?? p?.phone ?? '', Validators.required],
      comentarios: [String(p?.comentarios || p?.details || ''), Validators.required],
    });
    (group as FormGroup & { rowKey?: number }).rowKey = ++this.personRowSeq;
    return group;
  }

  trackPersonRow(_index: number, control: AbstractControl): number {
    return (control as FormGroup & { rowKey?: number }).rowKey ?? _index;
  }

  private normalizePositiveId(value: unknown): number | null {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  createPersonGroup(): FormGroup {
    return this.buildPersonGroup();
  }

  addPerson(): void {
    if (this.involvedPeople.length < 4) {
      this.involvedPeople.push(this.createPersonGroup());
      this.cdr.markForCheck();
    }
  }

  removePerson(index: number): void {
    if (this.activeTabId() === 'new' && this.involvedPeople.length <= 1) {
      this.notificationService.addNotification(
        'Solicitante requerido',
        'Al crear un incidente debe registrar al menos un solicitante.',
      );
      return;
    }
    const timer = this.personLookupTimers.get(index);
    if (timer) clearTimeout(timer);
    this.personLookupTimers.delete(index);
    this.personLastLookupKey.delete(index);
    this.involvedPeople.removeAt(index);
    this.personContactDigitsHint.set({});
    this.cdr.markForCheck();
  }

  onPersonDocumentInput(index: number): void {
    this.sanitizePersonDigitsControl(index, 'documentId');
    this.scheduleInvolvedPersonLookup(index, 'document');
  }

  onPersonContactInput(index: number): void {
    const stripped = this.sanitizeDigitsInArray(this.involvedPeople, index, 'contact');
    this.setDigitsHint(this.personContactDigitsHint, index, stripped);
    this.scheduleInvolvedPersonLookup(index, 'contact');
  }

  onIncidentPhoneBeforeInput(event: Event): void {
    if (!(event instanceof InputEvent)) return;
    const incoming = event.data ?? '';
    if (incoming && /\D/.test(incoming)) {
      event.preventDefault();
      this.incidentPhoneDigitsHint.set(true);
    }
  }

  onIncidentPhoneInput(event: Event): void {
    const el = event.target;
    if (!(el instanceof HTMLInputElement)) return;
    const digits = el.value.replace(/\D/g, '');
    const hadLetters = el.value !== digits;
    if (hadLetters) {
      this.incidentPhoneDigitsHint.set(true);
      el.value = digits;
      const ctrl = this.incidentForm.get('phone');
      if (ctrl && ctrl.value !== digits) {
        ctrl.setValue(digits, { emitEvent: false });
        ctrl.markAsDirty();
        ctrl.updateValueAndValidity({ emitEvent: false });
      }
    } else {
      this.incidentPhoneDigitsHint.set(false);
    }
  }

  onPlaceContactInput(index: number): void {
    const stripped = this.sanitizeDigitsInArray(this.involvedPlaces, index, 'contact');
    this.setDigitsHint(this.placeContactDigitsHint, index, stripped);
  }

  private sanitizePersonDigitsControl(index: number, controlName: 'documentId' | 'contact'): void {
    this.sanitizeDigitsInArray(this.involvedPeople, index, controlName);
  }

  private sanitizeDigitsInArray(
    array: FormArray,
    index: number,
    controlName: string,
  ): boolean {
    const group = array.at(index);
    if (!(group instanceof FormGroup)) return false;
    const ctrl = group.get(controlName);
    if (!ctrl) return false;
    const digits = String(ctrl.value ?? '').replace(/\D/g, '');
    if (ctrl.value === digits) return false;
    ctrl.setValue(digits, { emitEvent: false });
    return true;
  }

  private setDigitsHint(
    store: WritableSignal<Record<number, boolean>>,
    index: number,
    show: boolean,
  ): void {
    store.update((current) => {
      if (!!current[index] === show) return current;
      const next = { ...current };
      if (show) next[index] = true;
      else delete next[index];
      return next;
    });
  }

  lookupInvolvedPerson(index: number, field: 'document' | 'contact'): void {
    if (this.hydratingIncidentForm) return;
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return;

    if (field === 'document') {
      const digits = String(group.get('documentId')?.value ?? '').replace(/\D/g, '');
      if (digits.length < 5) return;
      this.personService.lookupByDocument(digits).subscribe((person) => {
        if (!person) return;
        this.applyInvolvedPersonLookup(index, person, `doc:${digits}`);
      });
      return;
    }

    const contact = String(group.get('contact')?.value ?? '').trim();
    if (this.normalizePhone(contact).length < 7) return;
    const phoneKey = this.normalizePhone(contact);
    this.personService.lookupRegisteredByPhone(contact).subscribe((person) => {
      if (!person) return;
      this.applyInvolvedPersonLookup(index, person, `phone:${phoneKey}`);
    });
  }

  private scheduleInvolvedPersonLookup(index: number, field: 'document' | 'contact'): void {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return;

    const lookupKey =
      field === 'document'
        ? `doc:${String(group.get('documentId')?.value ?? '').replace(/\D/g, '')}`
        : `phone:${this.normalizePhone(String(group.get('contact')?.value ?? ''))}`;

    const previous = this.personLastLookupKey.get(index);
    if (previous && previous !== lookupKey) {
      if (field === 'document' && previous.startsWith('doc:')) {
        this.clearInvolvedPersonRegistryFields(index, 'document');
        this.personLastLookupKey.delete(index);
      }
      if (field === 'contact' && previous.startsWith('phone:')) {
        this.clearInvolvedPersonRegistryFields(index, 'contact');
        this.personLastLookupKey.delete(index);
      }
    }

    const prev = this.personLookupTimers.get(index);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.lookupInvolvedPerson(index, field);
      this.personLookupTimers.delete(index);
    }, 450);
    this.personLookupTimers.set(index, timer);
  }

  private clearInvolvedPersonRegistryFields(
    index: number,
    changedField: 'document' | 'contact',
  ): void {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return;
    const patch: Record<string, unknown> = {
      primerNombre: '',
      segundoNombre: '',
      primerApellido: '',
      segundoApellido: '',
      roleId: '',
      cargoId: '',
      documentType: '',
      genderId: '',
    };
    if (changedField === 'document') {
      patch['contact'] = '';
    } else {
      patch['documentId'] = '';
    }
    group.patchValue(patch, { emitEvent: false });
    this.cdr.markForCheck();
  }

  private resolveCargoIdFromPerson(person: Person): number | null {
    const raw = person.cargoId ?? (person as Person & { id_cargo?: number }).id_cargo;
    const id = Number(raw);
    if (Number.isFinite(id) && id > 0) return id;
    const cargoName = String(person.cargo || '').trim().toLowerCase();
    if (!cargoName) return null;
    const found = this.judgeCargos().find(
      (c) => String(c.name || '').trim().toLowerCase() === cargoName,
    );
    return found != null ? Number(found.id) : null;
  }

  private applyJudgeCargoToRow(index: number, cargoId: number | null): void {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup) || cargoId == null) return;
    const ctrl = group.get('cargoId');
    if (!ctrl) return;
    ctrl.setValue(this.catalogSelectValue(cargoId), { emitEvent: false });
    this.cdr.markForCheck();
  }

  private ensureJudgeCargoOption(cargoId: number, cargoName?: string | null): void {
    if (this.judgeCargos().some((c) => Number(c.id) === Number(cargoId))) return;
    const name = String(cargoName || '').trim() || `Cargo #${cargoId}`;
    this.judgeCargos.update((list) => [...list, { id: Number(cargoId), name }]);
  }

  private applyInvolvedPersonLookup(index: number, person: Person, lookupKey: string): void {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return;

    const names = !person.primerNombre && person.name
      ? splitPersonName(person.name)
      : {
          primerNombre: person.primerNombre ?? '',
          segundoNombre: person.segundoNombre ?? '',
          primerApellido: person.primerApellido ?? '',
          segundoApellido: person.segundoApellido ?? '',
        };

    const roleId = person.roleId != null ? Number(person.roleId) : null;
    const cargoId = this.resolveCargoIdFromPerson(person);
    if (cargoId != null) {
      this.ensureJudgeCargoOption(cargoId, person.cargo);
    }

    const existingExpediente = String(group.get('comentarios')?.value ?? '').trim();
    group.patchValue(
      {
        primerNombre: names.primerNombre ?? '',
        segundoNombre: names.segundoNombre ?? '',
        primerApellido: names.primerApellido ?? '',
        segundoApellido: names.segundoApellido ?? '',
        roleId: this.catalogSelectValue(roleId),
        documentType: this.resolveDocumentType(person) ?? '',
        documentId: person.documentId ?? '',
        genderId: this.catalogSelectValue(person.genderId),
        contact: person.phone || person.contacto || '',
        comentarios: existingExpediente,
      },
      { emitEvent: false },
    );
    this.applyJudgeCargoToRow(index, cargoId);

    this.personLastLookupKey.set(index, lookupKey);
    const notifyKey = `solicitante:${lookupKey}:${person.id}`;
    if (!this.personLookupNotified.has(notifyKey)) {
      this.personLookupNotified.add(notifyKey);
      this.notificationService.addNotification(
        'Persona encontrada',
        `${person.name} cargada desde el registro.`,
      );
    }
    this.cdr.markForCheck();
  }

  private isPersonRowPartiallyFilled(group: FormGroup): boolean {
    const v = group.getRawValue();
    return !!(
      String(v.primerNombre || '').trim() ||
      String(v.primerApellido || '').trim() ||
      String(v.segundoNombre || '').trim() ||
      String(v.segundoApellido || '').trim() ||
      String(v.documentType || '').trim() ||
      String(v.documentId || '').trim() ||
      String(v.contact || '').trim() ||
      String(v.comentarios || '').trim() ||
      v.genderId != null ||
      this.normalizePositiveId(v.roleId) != null
    );
  }

  private isPersonRowSaveable(group: FormGroup): boolean {
    const v = group.getRawValue();
    const roleId = this.normalizePositiveId(v.roleId);
    if (!String(v.primerNombre || '').trim()) return false;
    if (!String(v.primerApellido || '').trim()) return false;
    if (roleId == null) return false;
    if (!String(v.documentType || '').trim()) return false;
    if (!String(v.documentId || '').trim()) return false;
    if (v.genderId == null || v.genderId === '') return false;
    if (!String(v.contact || '').trim()) return false;
    if (!String(v.comentarios || '').trim()) return false;
    if (this.isJudgeRoleId(roleId) && this.normalizePositiveId(v.cargoId) == null) return false;
    return true;
  }

  isJudgeRoleId(roleId: number | null | undefined): boolean {
    if (roleId == null) return false;
    const role = this.personRoles().find((r) => Number(r.id) === Number(roleId));
    return /^juez$/i.test(String(role?.name ?? '').trim());
  }

  isPersonJudgeRole(index: number): boolean {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return false;
    return this.isJudgeRoleId(group.get('roleId')?.value);
  }

  onPersonRoleChange(index: number): void {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return;
    const roleCtrl = group.get('roleId');
    if (roleCtrl) {
      roleCtrl.setValue(this.catalogSelectValue(roleCtrl.value), { emitEvent: false });
    }
    if (!this.isPersonJudgeRole(index)) {
      group.get('cargoId')?.setValue(null, { emitEvent: false });
    }
    this.cdr.markForCheck();
  }

  private personGroupToInvolvedPerson(group: FormGroup): InvolvedPerson | null {
    if (!this.isPersonRowSaveable(group)) return null;
    const v = group.getRawValue();
    const roleId = this.normalizePositiveId(v.roleId);
    const roleName =
      this.personRoles().find((r) => Number(r.id) === Number(roleId))?.name ?? '';
    const isJudge = this.isJudgeRoleId(roleId);
    const cargoId = isJudge ? this.normalizePositiveId(v.cargoId) : null;
    const cargoName = isJudge
      ? (this.judgeCargos().find((c) => Number(c.id) === Number(cargoId))?.name ?? undefined)
      : undefined;
    return {
      primerNombre: String(v.primerNombre).trim(),
      segundoNombre: String(v.segundoNombre || '').trim() || undefined,
      primerApellido: String(v.primerApellido).trim(),
      segundoApellido: String(v.segundoApellido || '').trim() || undefined,
      name: joinPersonName(v),
      role: roleName,
      roleId,
      cargoId,
      cargo: cargoName,
      documentType: v.documentType || undefined,
      documentId: String(v.documentId || '').trim() || undefined,
      genderId: this.normalizePositiveId(v.genderId),
      contact: String(v.contact || '').trim() || undefined,
      phone: String(v.contact || '').trim() || undefined,
      comentarios: String(v.comentarios || '').trim() || undefined,
      details: String(v.comentarios || '').trim() || undefined,
    };
  }

  private involvedPeopleForSave(): InvolvedPerson[] {
    const rows: InvolvedPerson[] = [];
    for (const g of this.involvedPeople.controls) {
      const person = this.personGroupToInvolvedPerson(g as FormGroup);
      if (person) rows.push(person);
    }
    return rows;
  }

  solicitantesForMedidas(): InvolvedPerson[] {
    return this.involvedPeopleForSave();
  }

  private vehicleGroupToInvolvedVehicle(group: FormGroup): InvolvedVehicle | null {
    if (!this.isVehicleRowFilled(group)) return null;
    const v = group.getRawValue();
    const role = String(v.role || '').trim() as VehicleRole;
    return {
      plate:
        String(v.plate || '')
          .trim()
          .toUpperCase() || '',
      role,
      make: String(v.make || '').trim() || undefined,
      model: String(v.model || '').trim() || undefined,
      color: String(v.color || '').trim() || undefined,
      details: String(v.details || '').trim() || undefined,
    };
  }

  private involvedVehiclesForSave(): InvolvedVehicle[] {
    const rows: InvolvedVehicle[] = [];
    for (const g of this.involvedVehicles.controls) {
      const vehicle = this.vehicleGroupToInvolvedVehicle(g as FormGroup);
      if (vehicle) rows.push(vehicle);
    }
    return rows;
  }

  private isPlaceRowPartiallyFilled(group: FormGroup): boolean {
    const v = group.getRawValue();
    return !!(
      String(v.name || '').trim() ||
      String(v.address || '').trim() ||
      String(v.contact || '').trim() ||
      String(v.comments || '').trim() ||
      this.normalizePositiveId(v.departmentId) != null ||
      this.normalizePositiveId(v.municipalityId) != null ||
      this.normalizePositiveId(v.roleId) != null
    );
  }

  private isPlaceRowSaveable(group: FormGroup): boolean {
    const v = group.getRawValue();
    return (
      this.normalizePositiveId(v.roleId) != null &&
      this.normalizePositiveId(v.departmentId) != null &&
      this.normalizePositiveId(v.municipalityId) != null
    );
  }

  private placeGroupToInvolvedPlace(group: FormGroup): InvolvedPlace | null {
    if (!this.isPlaceRowSaveable(group)) return null;
    const v = group.getRawValue();
    return {
      name: String(v.name || '').trim(),
      address: String(v.address || '').trim(),
      departmentId: this.normalizePositiveId(v.departmentId),
      municipalityId: this.normalizePositiveId(v.municipalityId),
      contact: String(v.contact || '').trim(),
      roleId: this.normalizePositiveId(v.roleId) ?? undefined,
      comments: String(v.comments || '').trim(),
    };
  }

  private involvedPlacesForSave(): InvolvedPlace[] {
    const rows: InvolvedPlace[] = [];
    for (const g of this.involvedPlaces.controls) {
      const place = this.placeGroupToInvolvedPlace(g as FormGroup);
      if (place) rows.push(place);
    }
    return rows;
  }

  private loadPersonCatalogs(): void {
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    this.personService.getPeople();
    this.personService.getPersonRoles(agency).subscribe({
      next: (rows) => {
        const roles = (Array.isArray(rows) ? rows : [])
          .map((r) => ({ ...r, id: Number(r.id) }))
          .filter((r) => Number.isFinite(r.id) && r.id > 0);
        this.personRoles.set(roles);
        this.cdr.markForCheck();
      },
      error: () => this.personRoles.set([]),
    });
    this.personService.getJudgeCargos(agency).subscribe({
      next: (rows) => {
        const cargos = (Array.isArray(rows) ? rows : [])
          .map((r) => ({ ...r, id: Number(r.id) }))
          .filter((r) => Number.isFinite(r.id) && r.id > 0);
        this.judgeCargos.set(cargos);
        this.involvedPeople.controls.forEach((ctrl, index) => {
          const group = ctrl as FormGroup;
          const cargoId = group.get('cargoId')?.value;
          if (cargoId != null) this.applyJudgeCargoToRow(index, Number(cargoId));
        });
        this.cdr.markForCheck();
      },
      error: () => this.judgeCargos.set([]),
    });
    this.personService.getGenders(agency).subscribe({
      next: (rows) => {
        this.genders.set(rows);
        this.cdr.markForCheck();
      },
      error: () => this.genders.set([]),
    });
    this.personService.getDocumentTypes().subscribe({
      next: (rows) => {
        this.documentTypes.set(rows);
        this.cdr.markForCheck();
      },
      error: () => this.documentTypes.set([]),
    });
  }

  private sessionAgency(): string {
    const code = String(this.authService.currentUser()?.agency ?? '').trim();
    return code || 'CSJ';
  }

  private loadOrigins(agency: string): void {
    this.originsLoaded.set(false);
    this.http.get<CatalogOption[]>('/api/origins', { params: { agency } }).subscribe({
      next: (rows) => {
        this.origins.set(Array.isArray(rows) ? rows : []);
        this.originsLoaded.set(true);
        this.cdr.markForCheck();
      },
      error: () => {
        this.origins.set([]);
        this.originsLoaded.set(true);
        this.cdr.markForCheck();
      },
    });
  }

  private loadIncidentCatalogs(): void {
    const agency = this.sessionAgency();
    this.loadOrigins(agency);
    this.loadAllIncidentStatuses(agency);
  }

  isStatusAllowed(catalogName: string): boolean {
    const name = String(catalogName ?? '').trim();
    const currentFormValue = String(this.incidentForm.get('status')?.value ?? '').trim();
    const effectiveCurrent =
      currentFormValue ||
      this.statusNameForForm(String(this.activeIncident()?.status ?? '').trim());
    if (name === effectiveCurrent) return true;

    if (this.ponalBlockedByEvent(name)) return false;

    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    if (this.activeTabId() !== 'new') {
      const savedStatusUi = catalogStatusToUiStatus(
        String(this.activeIncident()?.status ?? '').trim(),
      );
      if (!isForwardStatusTransition(savedStatusUi, name, agency)) {
        return false;
      }
      if (
        isCsjMedidasWorkflow(agency) &&
        !isCsjStatusChoiceAllowed(savedStatusUi, name, this.workflowGestion())
      ) {
        return false;
      }
      return this.incidentStatuses().some((st) => st.name === name);
    }

    const nameUi = catalogStatusToUiStatus(name);
    if (nameUi === 'Nuevo') return true;

    return this.allowedStatuses().some(
      (allowed) =>
        allowed === name ||
        allowed === nameUi ||
        catalogStatusToUiStatus(allowed) === nameUi,
    );
  }

  statusLabel(catalogName: string): string {
    return catalogStatusToUiStatus(catalogName);
  }

  statusFromForDropdown(): string {
    return catalogStatusToUiStatus(
      String(this.activeIncident()?.status ?? this.incidentForm.get('status')?.value ?? '').trim(),
    );
  }

  isStatusDisabled(catalogName: string): boolean {
    const name = String(catalogName ?? '').trim();
    if (!name) return true;

    const currentFormValue = String(this.incidentForm.get('status')?.value ?? '').trim();
    const effectiveCurrent =
      currentFormValue ||
      this.statusNameForForm(String(this.activeIncident()?.status ?? '').trim());
    if (name === effectiveCurrent) return false;

    if (this.isStatusAllowed(name)) return false;
    return true;
  }

  statusOptionLabel(catalogName: string): string {
    if (this.ponalBlockedByEvent(catalogName)) {
      return `${catalogStatusToUiStatus(catalogName)} (no aplica por tipo de evento)`;
    }
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    if (!isCsjMedidasWorkflow(agency) || this.activeTabId() === 'new') {
      return this.statusLabel(catalogName);
    }
    return statusOptionLabel(
      catalogName,
      this.statusFromForDropdown(),
      this.workflowGestion(),
      agency,
    );
  }

  statusDisabledReason(catalogName: string): string {
    if (
      this.ponalBlockedByEvent(catalogName) &&
      catalogStatusToUiStatus(catalogName) !==
        catalogStatusToUiStatus(String(this.incidentForm.get('status')?.value ?? '').trim())
    ) {
      return '«En gestión Ponal» solo está disponible para solicitudes de medidas de seguridad de funcionarios o de sedes judiciales.';
    }
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    if (!isCsjMedidasWorkflow(agency) || this.activeTabId() === 'new') return '';
    return (
      getCsjStatusDisabledReason(
        this.statusFromForDropdown(),
        catalogName,
        this.workflowGestion(),
      ) ?? ''
    );
  }

  private loadAllIncidentStatuses(agency: string, afterLoad?: () => void): void {
    this.incidentStatusesLoaded.set(false);
    this.http.get<CatalogOption[]>('/api/incident-statuses', { params: { agency } }).subscribe({
      next: (rows) => {
        this.incidentStatuses.set(Array.isArray(rows) ? rows : []);
        this.incidentStatusesLoaded.set(true);
        afterLoad?.();
        this.cdr.markForCheck();
      },
      error: () => {
        this.incidentStatuses.set([]);
        this.incidentStatusesLoaded.set(true);
        this.cdr.markForCheck();
      },
    });
  }

  private setupStatusDropdownForNew(agency: string): void {
    this.currentIncidentUiStatus.set('Nuevo');
    this.loadAllIncidentStatuses(agency, () => {
      this.allowedStatuses.set(['Nuevo']);
      if (this.activeTabId() === 'new') {
        this.incidentForm
          .get('status')
          ?.setValue(this.nuevoStatusCatalogName(), { emitEvent: false });
      }
      this.cdr.markForCheck();
    });
  }

  private setupStatusDropdownForEdit(agency: string, currentUiStatus: string): void {
    this.currentIncidentUiStatus.set(currentUiStatus);
    this.loadAllIncidentStatuses(agency, () => this.syncStatusControlFromActiveIncident());
  }

  private syncStatusControlFromActiveIncident(): void {
    if (this.activeTabId() === 'new') return;
    const incident = this.activeIncident();
    if (!incident) return;
    const resolved = this.statusNameForForm(String(incident.status ?? ''));
    const ctrl = this.incidentForm.get('status');
    if (!resolved || !ctrl || ctrl.value === resolved) return;
    ctrl.setValue(resolved, { emitEvent: false });
    this.scheduleFormSyncAfterStable(incident.id);
    this.cdr.markForCheck();
  }

  private pickOriginForLocationChannel(channel?: string): string {
    const list = this.origins();
    const ch = String(channel || 'whatsapp').toLowerCase();
    const keywords = ch === 'sms' ? ['sms'] : ['whatsapp', 'whats'];
    const hit = list.find((o) =>
      keywords.some((k) =>
        String(o.name || '')
          .toLowerCase()
          .includes(k),
      ),
    );
    return hit?.name || '';
  }

  private nuevoStatusCatalogName(): string {
    const list = this.incidentStatuses();
    if (list.some((s) => s.name === 'Nuevo')) return 'Nuevo';
    return list[0]?.name ?? '';
  }

  private currentEventName(): string {
    return String(
      this.incidentForm.get('event_id')?.value ?? this.activeIncident()?.type ?? '',
    ).trim();
  }

  private ponalBlockedByEvent(catalogName: string): boolean {
    if (catalogStatusToUiStatus(catalogName) !== 'En gestión Ponal') return false;
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    if (!isCsjMedidasWorkflow(agency)) return false;
    return !isEventoPonal(this.currentEventName());
  }

  private defaultStatusName(): string {
    return this.nuevoStatusCatalogName();
  }

  private statusNameForForm(uiStatus: string): string {
    const name = String(uiStatus ?? '').trim();
    if (!name) return '';
    const list = this.incidentStatuses();
    if (!list.length) return name;
    if (list.some((s) => s.name === name)) return name;
    const ui = catalogStatusToUiStatus(name);
    const byUi = list.find((s) => catalogStatusToUiStatus(s.name) === ui);
    if (byUi) return byUi.name;
    return name;
  }

  private ensureDefaultStatus(): void {
    const ctrl = this.incidentForm.get('status');
    if (!ctrl || String(ctrl.value || '').trim()) return;
    const def = this.defaultStatusName();
    if (def) ctrl.setValue(def, { emitEvent: false });
  }

  formatPlaceRoleLabel(name: string): string {
    return String(name || '').replaceAll('_', ' ');
  }

  private buildPlaceGroup(p?: Partial<InvolvedPlace>): FormGroup {
    return this.fb.group({
      name: [p?.name ?? ''],
      address: [p?.address ?? ''],
      departmentId: [this.catalogSelectValue(p?.departmentId), Validators.required],
      municipalityId: [this.catalogSelectValue(p?.municipalityId), Validators.required],
      contact: [p?.contact ?? ''],
      roleId: [this.catalogSelectValue(p?.roleId), Validators.required],
      comments: [p?.comments ?? ''],
    });
  }

  createPlaceGroup(): FormGroup {
    return this.buildPlaceGroup();
  }

  addPlace(): void {
    if (this.involvedPlaces.length < 4) {
      this.involvedPlaces.push(this.createPlaceGroup());
      this.attachPlaceDepartmentWatcher(this.involvedPlaces.length - 1);
      this.cdr.markForCheck();
    }
  }

  removePlace(index: number): void {
    if (this.involvedPlaces.length <= 1) {
      this.notificationService.addNotification(
        'Lugar requerido',
        'Cada incidente debe tener al menos un lugar asociado.',
      );
      return;
    }
    const oldMap = this.placeMunicipalities();
    this.involvedPlaces.removeAt(index);
    this.placeContactDigitsHint.set({});
    const next = new Map<number, ColombiaMunicipality[]>();
    for (let newIdx = 0; newIdx < this.involvedPlaces.length; newIdx++) {
      const oldIdx = newIdx < index ? newIdx : newIdx + 1;
      const list = oldMap.get(oldIdx);
      if (list) next.set(newIdx, list);
    }
    this.placeMunicipalities.set(next);
    this.reattachPlaceDepartmentWatchers();
    this.cdr.markForCheck();
  }

  placeMunicipalitiesFor(index: number): ColombiaMunicipality[] {
    return this.placeMunicipalities().get(index) ?? [];
  }

  placeMunicipalitiesReady(index: number): boolean {
    return this.placeMunicipalitiesLoaded().get(index) ?? false;
  }

  private setPlaceMunicipalitiesLoaded(index: number, loaded: boolean): void {
    this.placeMunicipalitiesLoaded.update((map) => {
      const next = new Map(map);
      next.set(index, loaded);
      return next;
    });
  }

  private detachPlaceDepartmentWatchers(): void {
    for (const sub of this.placeDeptSubs) sub.unsubscribe();
    this.placeDeptSubs = [];
  }

  private reattachPlaceDepartmentWatchers(): void {
    this.detachPlaceDepartmentWatchers();
    for (let i = 0; i < this.involvedPlaces.length; i++) {
      this.attachPlaceDepartmentWatcher(i);
    }
  }

  private attachPlaceDepartmentWatcher(index: number): void {
    const group = this.involvedPlaces.at(index);
    if (!(group instanceof FormGroup)) return;
    const control = group.get('departmentId');
    if (!control) return;
    const sub = control.valueChanges.subscribe((val) => {
      if (this.hydratingIncidentForm || this.locationCoordSync.isPatching()) return;
      this.refreshPlaceMunicipalities(index, Number(val)).catch(() => void 0);
    });
    this.placeDeptSubs.push(sub);
  }

  private async refreshPlaceMunicipalities(index: number, deptId: number): Promise<void> {
    const group = this.involvedPlaces.at(index);
    if (!(group instanceof FormGroup)) return;
    if (!this.hydratingIncidentForm) {
      group.patchValue({ municipalityId: '' }, { emitEvent: false });
    }
    if (!deptId) {
      this.setPlaceMunicipalities(index, []);
      this.setPlaceMunicipalitiesLoaded(index, false);
      return;
    }
    this.setPlaceMunicipalitiesLoaded(index, false);
    try {
      const rows = await firstValueFrom(this.colombiaGeo.getMunicipalities(deptId));
      this.setPlaceMunicipalities(index, rows);
    } catch {
      this.setPlaceMunicipalities(index, []);
      this.notificationService.addNotification(
        'Municipios no disponibles',
        'No se pudo cargar la lista de municipios. Intente seleccionar el departamento de nuevo.',
      );
    }
    this.setPlaceMunicipalitiesLoaded(index, true);
  }

  private setPlaceMunicipalities(index: number, rows: ColombiaMunicipality[]): void {
    this.placeMunicipalities.update((map) => {
      const next = new Map(map);
      next.set(index, rows);
      return next;
    });
    this.cdr.markForCheck();
  }

  private async loadPlaceMunicipalitiesForRow(
    index: number,
    departmentId?: number | null,
    municipalityId?: number | null,
  ): Promise<void> {
    const deptId = Number(departmentId);
    if (!deptId) return;
    this.setPlaceMunicipalitiesLoaded(index, false);
    try {
      const rows = await firstValueFrom(this.colombiaGeo.getMunicipalities(deptId));
      this.setPlaceMunicipalities(index, rows);
      if (municipalityId != null && !this.userEditedSinceHydrate) {
        const group = this.involvedPlaces.at(index);
        if (group instanceof FormGroup) {
          group.patchValue(
            { municipalityId: this.catalogSelectValue(municipalityId) },
            { emitEvent: false },
          );
        }
      }
      this.setPlaceMunicipalitiesLoaded(index, true);
      this.resyncBaselineIfUntouched();
    } catch {
      this.setPlaceMunicipalities(index, []);
      this.setPlaceMunicipalitiesLoaded(index, true);
    }
  }

  private loadPlaceRoles(): void {
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    this.http.get<CatalogOption[]>('/api/place-roles', { params: { agency } }).subscribe({
      next: (rows) => this.placeRoles.set(rows),
      error: () => this.placeRoles.set([]),
    });
  }

  private loadVehicleRoles(): void {
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    this.http.get<CatalogOption[]>('/api/vehicle-roles', { params: { agency } }).subscribe({
      next: (rows) => {
        const roles = (Array.isArray(rows) ? rows : [])
          .map((r) => ({ ...r, id: Number(r.id), name: String(r.name || '').trim() }))
          .filter((r) => Number.isFinite(r.id) && r.id > 0 && r.name);
        this.vehicleRoles.set(roles);
        this.cdr.markForCheck();
      },
      error: () => this.vehicleRoles.set([]),
    });
  }

  createVehicleGroup(): FormGroup {
    return this.fb.group({
      plate: ['', this.validateOptionalPlate],
      role: ['' as VehicleRole | ''],
      make: [''],
      model: [''],
      color: [''],
      details: [''],
    });
  }
  addVehicle(): void {
    if (this.involvedVehicles.length < 4) this.involvedVehicles.push(this.createVehicleGroup());
  }
  removeVehicle(index: number): void {
    const timer = this.vehicleLookupTimers.get(index);
    if (timer) clearTimeout(timer);
    this.vehicleLookupTimers.delete(index);
    this.vehicleLastLookupPlate.delete(index);
    this.involvedVehicles.removeAt(index);
  }

  onVehiclePlateInput(index: number): void {
    if (this.hydratingIncidentForm) return;
    const group = this.involvedVehicles.at(index);
    if (!(group instanceof FormGroup)) return;
    const currentPlate = String(group.get('plate')?.value || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    const previousPlate = this.vehicleLastLookupPlate.get(index) || '';
    if (!currentPlate) {
      this.clearVehicleRow(index);
      this.vehicleLastLookupPlate.delete(index);
    } else if (previousPlate && previousPlate !== currentPlate) {
      this.clearVehicleCatalogFields(index);
    }

    const prev = this.vehicleLookupTimers.get(index);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.normalizeAndLookupVehicle(index);
      this.vehicleLookupTimers.delete(index);
    }, 450);
    this.vehicleLookupTimers.set(index, timer);
  }

  normalizeVehiclePlate(index: number): void {
    const control = this.involvedVehicles.at(index)?.get('plate');
    if (!control) return;
    const cleaned = String(control.value || '')
      .toUpperCase()
      .replace(/\s+/g, '')
      .replace(/[^A-Z0-9-]/g, '');
    control.setValue(cleaned, { emitEvent: false });
    control.markAsTouched();
  }

  normalizeAndLookupVehicle(index: number): void {
    if (this.hydratingIncidentForm) return;
    this.normalizeVehiclePlate(index);
    const group = this.involvedVehicles.at(index);
    if (!(group instanceof FormGroup)) return;
    const plate = String(group.get('plate')?.value || '').trim();
    if (!plate) {
      this.clearVehicleRow(index);
      this.vehicleLastLookupPlate.delete(index);
      return;
    }
    if (group.get('plate')?.invalid) return;

    const normalizedPlate = plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (normalizedPlate.length < 5) return;
    if (this.vehicleLastLookupPlate.get(index) === normalizedPlate) return;

    this.incidentService.lookupVehicleByPlate(plate).subscribe({
      next: (vehicle) => {
        const patch: Partial<InvolvedVehicle> = {
          make: vehicle.make || '',
          model: vehicle.model || '',
          color: vehicle.color || '',
        };
        group.patchValue(patch, { emitEvent: false });
        this.vehicleLastLookupPlate.set(index, normalizedPlate);
        const notifyKey = `vehicle:${normalizedPlate}`;
        if (!this.vehicleLookupNotified.has(notifyKey)) {
          this.vehicleLookupNotified.add(notifyKey);
          this.notificationService.addNotification(
            'Vehículo encontrado',
            `Marca, modelo y color cargados para la placa ${plate}.`,
          );
        }
        this.cdr.markForCheck();
      },
      error: (err) => {
        if (err?.status === 404) {
          this.vehicleLastLookupPlate.delete(index);
          return;
        }
        this.notificationService.addNotification(
          'Error de consulta',
          'No se pudo consultar la información del vehículo por placa.',
        );
      },
    });
  }

  private clearVehicleCatalogFields(index: number): void {
    const group = this.involvedVehicles.at(index);
    if (!(group instanceof FormGroup)) return;
    group.patchValue({ make: '', model: '', color: '' }, { emitEvent: false });
    this.cdr.markForCheck();
  }

  private clearVehicleRow(index: number): void {
    const group = this.involvedVehicles.at(index);
    if (!(group instanceof FormGroup)) return;
    group.patchValue(
      {
        role: '',
        make: '',
        model: '',
        color: '',
        details: '',
      },
      { emitEvent: false },
    );
    this.cdr.markForCheck();
  }

  selectedIncidentType = computed(() => {
    const typeName = this.selectedIncidentTypeName();
    if (!typeName) return null;
    return this.incidentTypes().find((t) => t.name === typeName) || null;
  });

  recommendedProtocol = computed(() => {
    const incidentType = this.selectedIncidentType();
    if (!incidentType) return null;
    return (
      this.configService
        .responseProtocols()
        .find((p) => p.incidentTypeName === incidentType.name) || null
    );
  });

  filteredIncidents = computed(() => {
    const text = this.filterText().toLowerCase();
    const statusFilter = this.filterStatus();
    const incidents = this.incidents().filter((incident) => {
      const textMatch =
        !text ||
        incident.id.toLowerCase().includes(text) ||
        incident.type.toLowerCase().includes(text) ||
        incident.location.toLowerCase().includes(text) ||
        (incident.operator || '').toLowerCase().includes(text);
      const defaultListMatch = statusFilter || isVisibleInActiveViews(incident.status);
      const statusMatch =
        !statusFilter || incidentMatchesCatalogStatus(incident.status, statusFilter);
      return textMatch && defaultListMatch && statusMatch;
    });
    return this.sortIncidents(incidents);
  });

  listTotalPages = computed(() => {
    const total = this.filteredIncidents().length;
    const size = this.listPageSize();
    return Math.max(1, Math.ceil(total / size));
  });

  paginatedListIncidents = computed(() => {
    const all = this.filteredIncidents();
    const page = Math.min(this.listCurrentPage(), this.listTotalPages());
    const size = this.listPageSize();
    const start = (page - 1) * size;
    return all.slice(start, start + size);
  });

  private listPanelResizeObserver: ResizeObserver | null = null;

  private sortIncidents(incidents: Incident[]): Incident[] {
    return incidents
      .slice()
      .sort((a, b) => incidentIdSortKey(b.id) - incidentIdSortKey(a.id));
  }

  ngAfterViewInit(): void {
    const recalc = () => this.recalcListPageSize();
    this.listPanelResizeObserver = new ResizeObserver(() => recalc());
    queueMicrotask(() => {
      const panel = this.incidentListPanel?.nativeElement;
      if (panel) this.listPanelResizeObserver?.observe(panel);
      requestAnimationFrame(() => requestAnimationFrame(recalc));
    });
    window.addEventListener('resize', recalc);
    this.ngOnDestroyListPageResize = () => window.removeEventListener('resize', recalc);
  }

  private ngOnDestroyListPageResize: (() => void) | null = null;

  private recalcListPageSize(): void {
    if (this.activeTabId()) return;
    const size = this.measureListPageSize();
    if (size === null || size === this.listPageSize()) return;
    this.listPageSize.set(size);
    const totalPages = Math.max(1, Math.ceil(this.filteredIncidents().length / size));
    if (this.listCurrentPage() > totalPages) {
      this.listCurrentPage.set(totalPages);
    }
    this.cdr.markForCheck();
    queueMicrotask(() => {
      requestAnimationFrame(() => {
        const refined = this.measureListPageSize();
        if (refined !== null && refined < this.listPageSize()) {
          this.listPageSize.set(refined);
          this.cdr.markForCheck();
        }
      });
    });
  }

  private measureListPageSize(): number | null {
    const panel = this.incidentListPanel?.nativeElement;
    if (!panel || panel.clientHeight <= 0) return null;

    const tableWrap = panel.querySelector('.ims-incident-list-table-wrap') as HTMLElement | null;
    const thead = panel.querySelector('thead') as HTMLElement | null;
    if (!tableWrap || tableWrap.clientHeight <= 0) return null;

    const listArea = tableWrap.clientHeight - (thead?.offsetHeight ?? 40);
    if (listArea <= 0) return null;

    const rows = Array.from(panel.querySelectorAll('tbody tr')).filter(
      (row) => !row.querySelector('td[colspan]'),
    );
    let rowH = 43;
    for (let i = 0; i < Math.min(rows.length, 3); i++) {
      const h = rows[i].getBoundingClientRect().height;
      if (h > rowH) rowH = h;
    }

    const count = Math.floor((listArea - 8) / rowH);
    return Math.min(this.listPageSizeMax, Math.max(this.listPageSizeMin, count));
  }

  ngOnInit() {
    this.incidentLeaveGuard.register(
      () => this.shouldConfirmLeave(),
      (action) => this.requestLeaveOr(action),
    );

    // Siempre recargar: no reutilizar lista en memoria de otra sesión/agencia.
    this.incidentService.getIncidents();

    this.configService.getIncidentTypes().catch(() => void 0);
    this.configService.getResponseProtocols().catch(() => void 0);
    this.configService.getAuditLogs().catch(() => void 0);
    this.configService.getOperators().catch(() => void 0);
    this.loadDepartments().catch(() => void 0);
    this.loadPlaceRoles();
    this.loadVehicleRoles();
    this.loadPersonCatalogs();
    this.loadIncidentCatalogs();
    this.setupIncidentDepartmentFilter();

    this.typeSub = this.incidentForm.get('event_id')?.valueChanges.subscribe((typeName) => {
      this.selectedIncidentTypeName.set(typeName || null);
      const selectedType = this.incidentTypes().find((t) => t.name === typeName);
      if (!selectedType) return;

      const currentPriority = String(this.incidentForm.get('priority_id')?.value ?? '').trim();
      const typeChanged = typeName !== this.lastIncidentTypeName;
      const priorityEmpty = !currentPriority;
      const priorityMatchesPreviousDefault =
        !!this.lastTypeDefaultPriority && currentPriority === this.lastTypeDefaultPriority;
      const applyDefaultPriority =
        typeChanged &&
        !this.priorityManuallyOverridden &&
        (priorityEmpty || priorityMatchesPreviousDefault);

      const patch: { type: string; priority_id?: IncidentPriority; priority?: IncidentPriority } = {
        type: selectedType.name,
      };
      if (applyDefaultPriority) {
        patch.priority_id = selectedType.defaultPriority;
        patch.priority = selectedType.defaultPriority;
      }

      this.lastIncidentTypeName = typeName;
      this.lastTypeDefaultPriority = selectedType.defaultPriority;

      this.incidentForm.patchValue(patch, { emitEvent: false });
    });

    this.incidentForm.get('priority_id')?.valueChanges.subscribe((priority) => {
      const value = String(priority ?? '').trim();
      if (!value) return;
      this.priorityManuallyOverridden = true;
      this.incidentForm.patchValue({ priority: value as IncidentPriority }, { emitEvent: false });
    });

    this.setupPhoneLookup();
    this.setupLocationTextGuard();
    this.setupLocationSuggestions();
    this.setupStatusChangeHandler();
    this.formDirtySub = this.incidentForm.valueChanges.subscribe(() => {
      if (!this.hydratingIncidentForm && !this.locationCoordSync.isPatching()) {
        this.userEditedSinceHydrate = true;
      }
      this.cdr.markForCheck();
    });
  }

  private lastValidStatus = '';

  private syncLastValidStatus(): void {
    this.lastValidStatus = String(this.incidentForm.get('status')?.value ?? '').trim();
  }

  private setupStatusChangeHandler(): void {
    this.statusSub?.unsubscribe();
    const ctrl = this.incidentForm.get('status');
    if (!ctrl) return;

    this.lastValidStatus = String(ctrl.value ?? '').trim();

    this.statusSub = ctrl.valueChanges.subscribe((statusValue) => {
      const name = String(statusValue ?? '').trim();

      if (this.isStatusAllowed(name)) {
        this.lastValidStatus = name;
        if (!this.skipStatusNav && this.activeTabId() !== 'new') {
          this.navigateForWorkflowStatus(name);
        }
        return;
      }

      ctrl.setValue(this.lastValidStatus, { emitEvent: false });
      const reason = this.statusDisabledReason(name);
      this.notificationService.addNotification(
        'Estado no permitido',
        reason ||
          'Ese cambio de estado no está permitido en el flujo actual del incidente.',
      );
      this.cdr.markForCheck();
    });
  }

  private navigateForWorkflowStatus(catalogStatusName: string): void {
    const uiStatus = catalogStatusToUiStatus(catalogStatusName);
    if (uiStatus === 'Reiteraciones') {
      this.applyDetailTab('detalle');
      this.scrollToAgregarComentario();
      this.cdr.markForCheck();
      return;
    }
    if (shouldNavigateToMedidasTab(catalogStatusName)) {
      this.applyDetailTab('medidas');
      const hint = medidasTabHint(uiStatus, this.workflowGestion());
      if (hint) {
        this.notificationService.addNotification('Pestaña Medidas', hint);
      }
      this.cdr.markForCheck();
    }
  }

  currentAgency(): string {
    return this.authService.currentUser()?.agency ?? 'CSJ';
  }

  showMedidasTab(): boolean {
    return isCsjMedidasWorkflow(this.currentAgency()) && this.activeTabId() !== 'new';
  }

  private scrollToAgregarComentario(): void {
    setTimeout(() => {
      const el = this.agregarComentarioField?.nativeElement;
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el?.focus();
    }, 80);
  }

  requiresReiteracionCommentOnSave(): boolean {
    if (!isCsjMedidasWorkflow(this.currentAgency()) || this.activeTabId() === 'new') {
      return false;
    }
    const selected = catalogStatusToUiStatus(
      String(this.incidentForm.get('status')?.value ?? '').trim(),
    );
    const saved = catalogStatusToUiStatus(String(this.activeIncident()?.status ?? '').trim());
    return selected === 'Reiteraciones' && saved !== 'Reiteraciones';
  }

  commentFieldPlaceholder(): string {
    if (this.activeTabId() === 'new') {
      return 'Descripción del incidente, hechos reportados, notas...';
    }
    if (this.requiresReiteracionCommentOnSave()) {
      return 'Describa la reiteración ante UNP/Policía; al guardar pasará al historial de comentarios...';
    }
    const saved = catalogStatusToUiStatus(String(this.activeIncident()?.status ?? '').trim());
    if (saved === 'Reiteraciones') {
      return 'Nueva reiteración o comentario; al guardar pasa al historial y este campo se limpia...';
    }
    return 'Nuevo comentario; al guardar pasa al historial y este campo se limpia...';
  }

  private statusChangeLogsFor(incidentId: string): AuditLog[] {
    return this.auditLogs()
      .filter(
        (log) =>
          log.incidentId === incidentId && /cambio de estado/i.test(String(log.action ?? '')),
      )
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  }

  private logChangedStatusTo(log: AuditLog, uiStatus: string): boolean {
    const detail = (log.details ?? []).find((d) => /estado/i.test(String(d.field ?? '')));
    if (detail) return catalogStatusToUiStatus(String(detail.new ?? '').trim()) === uiStatus;
    const statusTo = textAfterMarker(String(log.action ?? ''), '→');
    return statusTo !== null ? catalogStatusToUiStatus(statusTo.trim()) === uiStatus : false;
  }

  reiteracionesCount(incident: Incident | null | undefined): number {
    if (!incident) return 0;
    const fromComments = countReiteracionNotes(incident.comments);
    const fromAudit = this.statusChangeLogsFor(incident.id).filter((log) =>
      this.logChangedStatusTo(log, 'Reiteraciones'),
    ).length;
    return Math.max(fromComments, fromAudit);
  }

  workflowStatusForMedidas(): string {
    const formStatus = catalogStatusToUiStatus(
      String(this.incidentForm.get('status')?.value ?? '').trim(),
    );
    const savedStatus = catalogStatusToUiStatus(
      String(this.activeIncident()?.status ?? '').trim(),
    );
    return formStatus || savedStatus || 'Nuevo';
  }

  private normalizePhone(phone: string): string {
    return phone.replace(/\D/g, '');
  }

  private sanitizePhoneControl(ctrl: AbstractControl | null): boolean {
    if (!ctrl) return false;
    const sanitized = String(ctrl.value ?? '').replace(/[^0-9+ ]/g, '');
    if (sanitized === ctrl.value) return false;
    ctrl.setValue(sanitized, { emitEvent: false });
    ctrl.markAsDirty();
    ctrl.updateValueAndValidity({ emitEvent: false });
    return true;
  }

  private setupPhoneLookup(): void {
    this.phoneSub?.unsubscribe();
    const phoneControl = this.incidentForm.get('phone');
    if (!phoneControl) return;

    this.phoneSub = phoneControl.valueChanges
      .pipe(
        tap(() => {
          if (this.sanitizePhoneControl(phoneControl)) {
            this.cdr.markForCheck();
          }
        }),
        debounceTime(400),
        distinctUntilChanged(),
        filter((phone): phone is string => {
          if (this.hydratingIncidentForm || this.activeTabId() !== 'new') return false;
          return !!phone && this.normalizePhone(phone).length >= 7;
        }),
        switchMap((phone) =>
          this.personService.lookupByPhone(phone).pipe(catchError(() => of(null))),
        ),
      )
      .subscribe((person) => {
        if (this.hydratingIncidentForm || this.activeTabId() !== 'new') return;
        this.applyPersonLookupResult(person);
      });
  }

  private setupLocationTextGuard(): void {
    this.locationTextSub?.unsubscribe();
    const locationControl = this.incidentForm.get('location');
    const departmentControl = this.incidentForm.get('departmentId');
    const municipalityControl = this.incidentForm.get('municipalityId');

    const invalidateCoordsIfStale = () => {
      if (this.hydratingIncidentForm) return;
      if (this.locationCoordSync.isPatching()) return;
      if (!this.locationFieldsEditedByUser) return;
      const latCtrl = this.incidentForm.get('lat');
      const lngCtrl = this.incidentForm.get('lng');
      const hasCoords = hasValidIncidentCoords(latCtrl?.value, lngCtrl?.value);
      if (!this.locationCoordSync.shouldInvalidate(this.getLocationSnapshot(), hasCoords)) {
        return;
      }
      latCtrl?.setValue(null, { emitEvent: false });
      lngCtrl?.setValue(null, { emitEvent: false });
      this.locationCoordSync.clearSync();
      this.trustedIncidentCoords = null;
      this.cdr.markForCheck();
    };

    const subs: Subscription[] = [];
    if (locationControl) {
      subs.push(
        locationControl.valueChanges.subscribe(() => {
          if (this.hydratingIncidentForm || this.locationCoordSync.isPatching()) return;
          this.locationFieldsEditedByUser = true;
          this.locationAreaPinnedByUser = false;
        }),
      );
    }
    if (departmentControl) {
      subs.push(
        departmentControl.valueChanges.subscribe(() => {
          if (this.hydratingIncidentForm || this.locationCoordSync.isPatching()) return;
          this.locationFieldsEditedByUser = true;
          this.locationAreaPinnedByUser = true;
          invalidateCoordsIfStale();
        }),
      );
    }
    if (municipalityControl) {
      subs.push(
        municipalityControl.valueChanges.subscribe(() => {
          if (this.hydratingIncidentForm || this.locationCoordSync.isPatching()) return;
          this.locationFieldsEditedByUser = true;
          this.locationAreaPinnedByUser = true;
          invalidateCoordsIfStale();
        }),
      );
    }
    this.locationTextSub = new Subscription();
    subs.forEach((s) => this.locationTextSub?.add(s));
  }

  private setupLocationSuggestions(): void {
    this.locationSuggestSub?.unsubscribe();
    const locationControl = this.incidentForm.get('location');
    if (!locationControl) return;
    this.locationSuggestSub = locationControl.valueChanges
      .pipe(debounceTime(LOCATION_SUGGEST_DEBOUNCE_MS), distinctUntilChanged())
      .subscribe((value) => {
        if (this.hydratingIncidentForm || this.locationCoordSync.isPatching()) {
          this.clearLocationSuggestions();
          return;
        }
        void this.loadLocationSuggestions(String(value ?? '').trim());
      });
  }

  private applyPersonLookupResult(person: Person | null): void {
    if (!person) return;
    this.fillOrAddInvolvedPerson(person);
    this.cdr.markForCheck();
  }

  private fillOrAddInvolvedPerson(person: Person): void {
    const personKey = this.normalizePhone(person.phone || person.contacto || '');
    const personDoc = String(person.documentId || '').replace(/\D/g, '');
    const existingIndex = this.involvedPeople.controls.findIndex((ctrl) => {
      const doc = String(ctrl.get('documentId')?.value || '').replace(/\D/g, '');
      const contact = this.normalizePhone(String(ctrl.get('contact')?.value || ''));
      return (
        (!!personDoc && doc === personDoc) || (!!personKey && !!contact && contact === personKey)
      );
    });

    let targetIndex = existingIndex;
    if (targetIndex < 0) {
      targetIndex = this.involvedPeople.controls.findIndex(
        (ctrl) => !this.isPersonRowPartiallyFilled(ctrl as FormGroup),
      );
    }
    if (targetIndex < 0 && this.involvedPeople.length < 4) {
      this.involvedPeople.push(this.createPersonGroup());
      targetIndex = this.involvedPeople.length - 1;
    }
    if (targetIndex < 0) return;

    const lookupKey = personKey
      ? `phone:${personKey}`
      : personDoc
        ? `doc:${personDoc}`
        : `person:${person.id}`;
    // Misma ruta que solicitantes: incluye cargoId cuando el rol es Juez.
    this.applyInvolvedPersonLookup(targetIndex, person, lookupKey);
  }

  isFormSelectEmpty(controlName: string): boolean {
    const value = this.incidentForm.get(controlName)?.value;
    return value == null || value === '';
  }

  private pruneEmptyInvolvedEntries(): void {
    for (let i = this.involvedPeople.length - 1; i >= 0; i--) {
      if (!this.isPersonRowPartiallyFilled(this.involvedPeople.at(i) as FormGroup)) {
        this.involvedPeople.removeAt(i);
      }
    }
    for (let i = this.involvedVehicles.length - 1; i >= 0; i--) {
      const group = this.involvedVehicles.at(i) as FormGroup;
      if (!this.isVehicleRowFilled(group)) {
        this.involvedVehicles.removeAt(i);
      }
    }
    for (let i = this.involvedPlaces.length - 1; i >= 0; i--) {
      const group = this.involvedPlaces.at(i) as FormGroup;
      if (!this.isPlaceRowPartiallyFilled(group)) this.involvedPlaces.removeAt(i);
    }
  }

  private collectTopLevelFormErrors(): string[] {
    const labels: Record<string, string> = {
      event_id: 'Tipo de evento',
      priority_id: 'Prioridad',
      status: 'Estado',
      origin: 'Origen',
      location: 'Dirección del hecho',
      lat: 'Ubicación en mapa (latitud)',
      lng: 'Ubicación en mapa (longitud)',
      phone: 'Teléfono (formato inválido)',
    };
    const missing: string[] = [];
    for (const [key, label] of Object.entries(labels)) {
      if (this.incidentForm.get(key)?.invalid) missing.push(label);
    }
    if (this.isCommentMissing()) missing.push('Agregar comentario');
    return missing;
  }

  private collectInvolvedPeopleErrors(): string[] {
    if (this.involvedPeopleForSave().length === 0) {
      return [
        'Al menos un solicitante con los datos obligatorios (excepto segundo nombre y segundo apellido)',
      ];
    }
    for (const g of this.involvedPeople.controls) {
      const group = g as FormGroup;
      if (!this.isPersonRowPartiallyFilled(group)) continue;
      if (!this.isPersonRowSaveable(group)) {
        return [
          'Solicitante: complete tipo y número de documento, género, rol, teléfono y ubicación de expediente',
        ];
      }
    }
    return [];
  }

  private collectInvolvedPlacesErrors(): string[] {
    if (this.involvedPlacesForSave().length === 0) {
      return ['Al menos un lugar asociado con rol, departamento y municipio'];
    }
    for (const g of this.involvedPlaces.controls) {
      const group = g as FormGroup;
      if (!this.isPlaceRowPartiallyFilled(group)) continue;
      if (!this.isPlaceRowSaveable(group)) {
        return ['Lugar asociado: complete rol, departamento y municipio'];
      }
    }
    return [];
  }

  private collectInvolvedVehiclesErrors(): string[] {
    const missing: string[] = [];
    for (const g of this.involvedVehicles.controls) {
      const group = g as FormGroup;
      if (!this.isVehicleRowFilled(group)) continue;
      const plate = String(group.get('plate')?.value || '').trim();
      if (plate && group.get('plate')?.invalid) {
        missing.push(`Placa inválida (${plate}: use 5-8 caracteres, letras o números)`);
      }
    }
    return missing;
  }

  private describeFormErrors(): string {
    const missing = [
      ...this.collectTopLevelFormErrors(),
      ...this.collectInvolvedPeopleErrors(),
      ...this.collectInvolvedPlacesErrors(),
      ...this.collectInvolvedVehiclesErrors(),
    ];
    const unique = [...new Set(missing)];
    return unique.length ? `Complete: ${unique.join(', ')}.` : 'Revise los campos obligatorios.';
  }

  toggleRegistrationForm() {
    if (!this.showNewIncidentTab() && !this.canCreate()) return;
    if (this.showNewIncidentTab()) {
      this.closeNewIncidentTab();
    } else {
      this.showNewIncidentTab.set(true);
      this.setActiveTab('new');
    }
  }

  private resolveIncidentForTab(tabId: string): Incident | undefined {
    const fromTabs = this.openIncidentTabs().find((inc) => inc.id === tabId);
    const fresh = this.incidentService.incidents().find((inc) => inc.id === tabId);
    const merged = fresh ? { ...(fromTabs ?? fresh), ...fresh } : fromTabs;
    if (fresh && fromTabs) {
      this.openIncidentTabs.update((tabs) =>
        tabs.map((t) => (t.id === tabId ? { ...t, ...fresh } : t)),
      );
    }
    return merged;
  }

  openIncidentTab(incident: Incident) {
    const fresh =
      this.incidentService.incidents().find((i) => i.id === incident.id) ?? incident;
    this.auditClient.incidentView(fresh.id, 'Incidentes');
    if (this.openIncidentTabs().some((tab) => tab.id === fresh.id)) {
      this.openIncidentTabs.update((tabs) =>
        tabs.map((t) => (t.id === fresh.id ? { ...t, ...fresh } : t)),
      );
      this.setActiveTab(fresh.id);
    } else if (this.openIncidentTabs().length < this.MAX_TABS) {
      this.openIncidentTabs.update((tabs) => [...tabs, fresh]);
      this.setActiveTab(fresh.id);
      this.notificationService.addNotification(
        'Pestaña Abierta',
        `Se abrió el incidente #${incident.id}.`,
        incident.id,
      );
    } else {
      this.notificationService.addNotification(
        'Límite Alcanzado',
        'Cierre una pestaña para abrir una nueva.',
      );
    }
  }

  setActiveTab(tabId: string) {
    if (this.activeTabId() === tabId) return;
    this.requestLeaveOr(() => this.applyActiveTab(tabId));
  }

  private applyActiveTab(tabId: string) {
    if (this.activeTabId() === 'new') {
      this.newIncidentFormState.set(this.incidentForm.getRawValue() as Partial<Incident>);
    }
    this.medidasPendingChanges.set(false);
    this.medidasEngaged = false;
    this.syncedFormFingerprint = null;
    this.activeTabId.set(tabId);
  }

  private hasPendingMedidasChanges(): boolean {
    if (!this.medidasEngaged && this.detailTab() !== 'medidas') {
      return false;
    }
    if (this.detailTab() === 'medidas') {
      return (
        this.medidasPendingChanges() || (this.medidasPanel?.hasPendingChanges() ?? false)
      );
    }
    return this.medidasPendingChanges();
  }

  onMedidasPendingChanges(pending: boolean): void {
    this.medidasPendingChanges.set(pending);
    this.cdr.markForCheck();
  }

  private hasPendingIncidentSave(): boolean {
    const tabId = this.activeTabId();
    if (!tabId || tabId === 'new') return false;
    if (this.incidentFieldsDirty()) return true;
    if (String(this.incidentForm.get('agregarComentario')?.value ?? '').trim()) return true;
    if (this.hasPendingMedidasChanges()) return true;
    return this.hasFormEditsSinceSync();
  }

  private describeFormFieldChanges(incident: Incident): string[] {
    const items: string[] = [];
    const form = this.incidentForm.getRawValue();
    const formStatus = catalogStatusToUiStatus(String(form.status ?? '').trim());
    const savedStatus = catalogStatusToUiStatus(String(incident.status ?? '').trim());
    if (formStatus !== savedStatus) {
      items.push(`Estado (${savedStatus} → ${formStatus})`);
    }

    if (this.incidentTypeKeyFromForm(form.event_id) !== this.incidentTypeKeyFromIncident(incident)) {
      const typeName = String(form.event_id ?? incident.type ?? '').trim() || 'Sin tipo';
      const savedType = String(incident.type ?? '').trim();
      items.push(
        savedType && savedType !== typeName
          ? `Tipo de incidente (${this.formatLeaveFieldDelta(savedType, typeName)})`
          : `Tipo de incidente (${typeName})`,
      );
    }

    const formPriority = this.resolveFormPriority(form);
    const savedPriority = this.resolveFormPriority(incident);
    if (formPriority !== savedPriority) {
      items.push(`Prioridad (${savedPriority} → ${formPriority})`);
    }

    const formOrigin = String(form.origin ?? '').trim();
    const savedOrigin = String(incident.origin ?? '').trim();
    if (formOrigin !== savedOrigin) {
      items.push(`Origen (${this.formatLeaveFieldDelta(savedOrigin, formOrigin)})`);
    }

    const formPhone = this.normalizePhone(String(form.phone ?? ''));
    const savedPhone = this.normalizePhone(String(incident.phone ?? ''));
    if (formPhone !== savedPhone) {
      items.push(`Teléfono (${this.formatLeaveFieldDelta(savedPhone, formPhone)})`);
    }

    const formLocation = String(form.location ?? '').trim();
    const savedLocation = String(incident.location ?? '').trim();
    if (formLocation !== savedLocation) {
      items.push(`Dirección (${this.formatLeaveFieldDelta(savedLocation, formLocation, 28)})`);
    }
    if (!this.coordsMatch(form.lat, form.lng, incident.lat, incident.lng)) {
      items.push('Pin en el mapa');
    }
    if (
      this.normalizeOptionalId(form.departmentId) !==
      this.normalizeOptionalId(incident.departmentId)
    ) {
      items.push('Departamento');
    }
    if (
      this.normalizeOptionalId(form.municipalityId) !==
      this.normalizeOptionalId(incident.municipalityId)
    ) {
      items.push('Municipio');
    }
    if (
      this.normalizeLocationPhoneCompare(form.locationPhoneNumber) !==
      this.normalizeLocationPhoneCompare(incident.locationPhoneNumber)
    ) {
      items.push('Teléfono del enlace GPS');
    }
    if (
      !this.jsonStableEqual(
        this.involvedPeopleSnapshot(this.involvedPeopleForSave()),
        this.involvedPeopleSnapshot(incident.involvedPeople ?? []),
      )
    ) {
      items.push('Personas involucradas');
    }
    items.push(...this.describeInvolvedPlaceChanges(incident));
    if (
      !this.jsonStableEqual(
        this.involvedVehiclesFormSnapshot(),
        this.involvedVehiclesSnapshot(incident.involvedVehicles ?? []),
      )
    ) {
      items.push('Vehículos involucrados');
    }

    return items;
  }

  private incidentFormDiffersFromSaved(incident: Incident): boolean {
    return this.describeFormFieldChanges(incident).length > 0;
  }

  private describeNewIncidentDraftChanges(): string[] {
    const items: string[] = [];
    const v = this.incidentForm.getRawValue();
    if (String(v.event_id || '').trim()) {
      items.push(`Tipo: ${String(v.event_id).trim()}`);
    }
    if (String(v.priority_id || '').trim()) {
      items.push(`Prioridad: ${String(v.priority_id).trim()}`);
    }
    if (String(v.location || '').trim()) {
      items.push('Ubicación / dirección');
    }
    if (hasValidIncidentCoords(v.lat, v.lng)) {
      items.push('Pin en el mapa');
    }
    if (String(v.agregarComentario || '').trim()) {
      items.push('Descripción del incidente');
    }
    if (this.involvedPeople.length > 0) {
      items.push('Personas involucradas');
    }
    if (this.involvedPlaces.length > 0) {
      items.push('Lugares involucrados');
    }
    if (this.involvedVehicles.length > 0) {
      items.push('Vehículos involucrados');
    }
    return items.length ? items : ['Datos del borrador'];
  }

  private buildLeaveConfirmSummary(): LeaveConfirmChangeItem[] {
    const tabId = this.activeTabId();
    const raw =
      tabId === 'new'
        ? this.describeNewIncidentDraftChanges()
        : this.collectPendingIncidentChangeLabels();

    return raw.map((text) => this.toLeaveConfirmChangeItem(text));
  }

  private collectPendingIncidentChangeLabels(): string[] {
    const items: string[] = [];
    if (String(this.incidentForm.get('agregarComentario')?.value ?? '').trim()) {
      items.push('Comentario nuevo sin guardar');
    }
    if (this.hasPendingMedidasChanges()) {
      const medidasLabels = this.medidasPanel?.pendingChangeLabels() ?? [];
      items.push(...(medidasLabels.length ? medidasLabels : ['Medidas y gestión']));
    }

    const incident = this.activeIncident();
    items.push(
      ...(incident
        ? this.describeFormFieldChanges(incident)
        : this.describeFormFieldChangesSinceSync()),
    );

    return items.length ? items : ['Cambios en el incidente'];
  }

  private describeFormFieldChangesSinceSync(): string[] {
    const tabId = this.activeTabId();
    const baseline = this.syncedFormFingerprint;
    if (!tabId || tabId === 'new' || !baseline || baseline.incidentId !== tabId) {
      return [];
    }

    const base = parseFormFingerprint(baseline.fp);
    const current = parseFormFingerprint(this.buildFormPersistenceFingerprint());
    if (!base || !current) return [];

    return describeFormFingerprintChanges(base, current, (before, after, maxEach) =>
      this.formatLeaveFieldDelta(before, after, maxEach),
    );
  }

  private toLeaveConfirmChangeItem(text: string): LeaveConfirmChangeItem {
    const trimmed = text.trim();
    const paren = splitParenSuffix(trimmed);
    if (paren) {
      return { label: paren[0].trim(), detail: paren[1].trim() };
    }
    const colon = splitLabelColon(trimmed);
    if (colon) {
      return { label: colon[0].trim(), detail: colon[1].trim() };
    }
    return { label: trimmed };
  }

  private truncateLeaveDetail(value: string, max = 32): string {
    const t = value.trim();
    if (!t) return '—';
    if (t.length <= max) return t;
    return `${t.slice(0, max - 1)}…`;
  }

  private formatLeaveFieldDelta(before: string, after: string, maxEach = 24): string {
    const b = this.truncateLeaveDetail(before, maxEach);
    const a = this.truncateLeaveDetail(after, maxEach);
    if (b === '—' && a !== '—') return a;
    if (b !== '—' && a === '—') return `${b} → —`;
    return `${b} → ${a}`;
  }

  leaveConfirmPrimaryActionLabel(): string {
    return this.leaveConfirmForNewTab() ? 'Crear incidente' : 'Guardar cambios';
  }

  private jsonStableEqual(a: unknown, b: unknown): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private involvedPeopleFormSnapshot(): unknown[] {
    const rows: InvolvedPerson[] = [];
    for (const ctrl of this.involvedPeople.controls) {
      if (!(ctrl instanceof FormGroup)) continue;
      const v = ctrl.getRawValue();
      const person: InvolvedPerson = {
        primerNombre: String(v.primerNombre ?? '').trim(),
        segundoNombre: String(v.segundoNombre ?? '').trim(),
        primerApellido: String(v.primerApellido ?? '').trim(),
        segundoApellido: String(v.segundoApellido ?? '').trim(),
        roleId: this.normalizePositiveId(v.roleId) ?? undefined,
        cargoId: this.normalizePositiveId(v.cargoId),
        documentType: String(v.documentType ?? '').trim(),
        documentId: String(v.documentId ?? '').trim(),
        genderId: this.normalizePositiveId(v.genderId),
        contact: String(v.contact ?? '').trim(),
        comentarios: String(v.comentarios ?? '').trim(),
      };
      if (
        person.primerNombre ||
        person.segundoNombre ||
        person.primerApellido ||
        person.segundoApellido ||
        person.roleId != null ||
        person.cargoId != null ||
        person.documentType ||
        person.documentId ||
        person.genderId != null ||
        person.contact ||
        person.comentarios
      ) {
        rows.push(person);
      }
    }
    return this.involvedPeopleSnapshot(rows);
  }

  private involvedPeopleSnapshot(people: InvolvedPerson[]): unknown[] {
    return people.map((p) => ({
      primerNombre: String(p.primerNombre ?? '').trim(),
      segundoNombre: String(p.segundoNombre ?? '').trim(),
      primerApellido: String(p.primerApellido ?? '').trim(),
      segundoApellido: String(p.segundoApellido ?? '').trim(),
      roleId: this.normalizePositiveId(p.roleId),
      cargoId: this.normalizePositiveId(p.cargoId),
      documentType: String(p.documentType ?? '').trim(),
      documentId: String(p.documentId ?? '').trim(),
      genderId: this.normalizePositiveId(p.genderId),
      contact: String(p.contact ?? p.phone ?? '').trim(),
      comentarios: String(p.comentarios ?? p.details ?? '').trim(),
    }));
  }

  private describeInvolvedPlaceChanges(incident: Incident): string[] {
    const saved = incident.involvedPlaces ?? [];
    const formRows = this.currentInvolvedPlaceRows();
    if (
      this.jsonStableEqual(
        this.involvedPlacesSnapshot(formRows),
        this.involvedPlacesSnapshot(saved),
      )
    ) {
      return [];
    }

    const items: string[] = [];
    const count = Math.max(formRows.length, saved.length);
    for (let i = 0; i < count; i++) {
      const form = formRows[i];
      const prev = saved[i];
      if (!form || !prev) {
        items.push(form ? 'Lugar agregado' : 'Lugar eliminado');
        continue;
      }
      const ref = this.placeChangeRef(form, prev, i);
      this.pushNamedFieldChange(
        items,
        'Rol del lugar',
        ref,
        this.placeRoleName(prev.roleId, prev.roleName),
        this.placeRoleName(form.roleId),
      );
      this.pushNamedFieldChange(
        items,
        'Departamento del lugar',
        ref,
        this.placeDepartmentName(prev.departmentId, prev.departmentName),
        this.placeDepartmentName(form.departmentId),
      );
      this.pushNamedFieldChange(
        items,
        'Municipio del lugar',
        ref,
        this.placeMunicipalityName(i, prev.municipalityId, prev.municipalityName),
        this.placeMunicipalityName(i, form.municipalityId),
      );
      this.pushNamedFieldChange(items, 'Nombre del lugar', ref, prev.name, form.name);
      this.pushNamedFieldChange(items, 'Dirección del lugar', ref, prev.address, form.address);
      this.pushNamedFieldChange(items, 'Contacto del lugar', ref, prev.contact, form.contact);
      this.pushNamedFieldChange(items, 'Comentarios del lugar', ref, prev.comments, form.comments);
    }
    return items.length ? items : ['Lugares involucrados'];
  }

  private placeChangeRef(form: InvolvedPlace, prev: InvolvedPlace, index: number): string {
    const name = String(form.name || prev.name || '').trim();
    const role = this.placeRoleName(form.roleId, prev.roleName);
    const label = name || (role !== '—' ? role : '');
    return label || `lugar ${index + 1}`;
  }

  private pushNamedFieldChange(
    items: string[],
    label: string,
    ref: string,
    before: unknown,
    after: unknown,
  ): void {
    const oldText = String(before ?? '').trim();
    const newText = String(after ?? '').trim();
    if (oldText === newText) return;
    items.push(
      `${label} (${ref}) (${this.formatLeaveFieldDelta(oldText || '—', newText || '—')})`,
    );
  }

  private placeRoleName(roleId: unknown, fallbackName?: string): string {
    const id = this.normalizePositiveId(roleId);
    if (id == null) return '—';
    const fromCatalog = this.placeRoles().find((role) => Number(role.id) === id)?.name;
    return String(fromCatalog || fallbackName || id).trim();
  }

  private placeDepartmentName(departmentId: unknown, fallbackName?: string): string {
    const id = this.normalizePositiveId(departmentId);
    if (id == null) return '—';
    const fromCatalog = this.departments().find((dept) => Number(dept.id) === id)?.name;
    return String(fromCatalog || fallbackName || id).trim();
  }

  private placeMunicipalityName(
    index: number,
    municipalityId: unknown,
    fallbackName?: string,
  ): string {
    const id = this.normalizePositiveId(municipalityId);
    if (id == null) return '—';
    const fromList = this.placeMunicipalitiesFor(index).find((mun) => Number(mun.id) === id)?.name;
    return String(fromList || fallbackName || id).trim();
  }

  private currentInvolvedPlaceRows(): InvolvedPlace[] {
    const rows: InvolvedPlace[] = [];
    for (const ctrl of this.involvedPlaces.controls) {
      if (!(ctrl instanceof FormGroup)) continue;
      const v = ctrl.getRawValue();
      const place: InvolvedPlace = {
        name: String(v.name ?? '').trim(),
        address: String(v.address ?? '').trim(),
        departmentId: this.normalizePositiveId(v.departmentId),
        municipalityId: this.normalizePositiveId(v.municipalityId),
        contact: String(v.contact ?? '').trim(),
        roleId: this.normalizePositiveId(v.roleId) ?? undefined,
        comments: String(v.comments ?? '').trim(),
      };
      if (
        place.name ||
        place.address ||
        place.contact ||
        place.comments ||
        place.roleId != null ||
        place.departmentId != null ||
        place.municipalityId != null
      ) {
        rows.push(place);
      }
    }
    return rows;
  }

  private involvedPlacesSnapshot(places: InvolvedPlace[]): unknown[] {
    return places.map((p) => ({
      name: String(p.name ?? '').trim(),
      address: String(p.address ?? '').trim(),
      departmentId: this.normalizePositiveId(p.departmentId),
      municipalityId: this.normalizePositiveId(p.municipalityId),
      contact: String(p.contact ?? '').trim(),
      roleId: this.normalizePositiveId(p.roleId),
      comments: String(p.comments ?? '').trim(),
    }));
  }

  private involvedPlacesFormSnapshot(): unknown[] {
    return this.involvedPlacesSnapshot(this.currentInvolvedPlaceRows());
  }

  private involvedVehiclesFormSnapshot(): unknown[] {
    const rows: InvolvedVehicle[] = [];
    for (const ctrl of this.involvedVehicles.controls) {
      if (!(ctrl instanceof FormGroup)) continue;
      const vehicle = this.vehicleGroupToInvolvedVehicle(ctrl);
      if (vehicle) rows.push(vehicle);
    }
    return this.involvedVehiclesSnapshot(rows);
  }

  private involvedVehiclesSnapshot(vehicles: InvolvedVehicle[]): unknown[] {
    return vehicles.map((v) => ({
      plate: String(v.plate ?? '')
        .trim()
        .toUpperCase(),
      role: String(v.role ?? '').trim(),
      make: String(v.make ?? '').trim(),
      model: String(v.model ?? '').trim(),
      color: String(v.color ?? '').trim(),
      details: String(v.details ?? '').trim(),
    }));
  }

  private notifyNoIncidentChanges(): void {
    this.notificationService.addNotification(
      'Sin cambios',
      'No hay nada por actualizar en este incidente.',
    );
  }

  private medidasSavedNotificationMessage(
    incidentId: string,
    suffix: string,
    saveDelta?: string,
  ): string {
    const medidas = String(saveDelta ?? '').trim();
    if (medidas) {
      return `Se registró en ${incidentId}: ${medidas}. ${suffix}`;
    }
    return suffix;
  }

  private buildStatusChangeDetail(baseStatus: string, newStatus: string): string | null {
    if (baseStatus === newStatus) return null;
    return `estado cambiado de «${baseStatus}» a «${newStatus}»`;
  }

  private buildCommentDetail(
    draftComment: string,
    newStatus: string,
    reiterationNumber?: number,
  ): string | null {
    const comment = String(draftComment ?? '').trim();
    if (!comment) return null;
    const excerpt = comment.length > 72 ? `${comment.slice(0, 71)}…` : comment;
    if (newStatus === 'Reiteraciones' && reiterationNumber != null) {
      return `reiteración N.º ${reiterationNumber}: «${excerpt}»`;
    }
    return `comentario agregado: «${excerpt}»`;
  }

  private buildPriorityDetail(base: Incident, final: Incident): string | null {
    const basePriority = String(base.priority_id ?? base.priority ?? '').trim();
    const newPriority = String(final.priority_id ?? final.priority ?? '').trim();
    if (basePriority && newPriority && basePriority !== newPriority) {
      return `prioridad actualizada a ${newPriority}`;
    }
    return null;
  }

  private buildOriginDetail(base: Incident, final: Incident): string | null {
    if (String(base.origin ?? '').trim() === String(final.origin ?? '').trim()) return null;
    return `origen: ${String(final.origin ?? '').trim()}`;
  }

  private buildLocationDetail(base: Incident, final: Incident): string | null {
    if (String(base.location ?? '').trim() === String(final.location ?? '').trim()) return null;
    return 'ubicación del incidente modificada';
  }

  private buildPlacesDetail(base: Incident): string | null {
    const labels = this.describeInvolvedPlaceChanges(base);
    if (!labels.length) return null;
    return labels.join('. ');
  }

  private buildPeopleDetail(base: Incident, final: Incident): string | null {
    const basePeople = base.involvedPeople?.length ?? 0;
    const newPeople = final.involvedPeople?.length ?? 0;
    if (basePeople === newPeople) return null;
    return `personas involucradas: ${newPeople}`;
  }

  private buildIncidentUpdateNotification(
    incidentId: string,
    base: Incident,
    final: Incident,
    draftComment: string,
    reiterationNumber?: number,
  ): { title: string; message: string } {
    const baseStatus = catalogStatusToUiStatus(String(base.status ?? '').trim());
    const newStatus = catalogStatusToUiStatus(String(final.status ?? '').trim());

    const details = [
      this.buildStatusChangeDetail(baseStatus, newStatus),
      this.buildCommentDetail(draftComment, newStatus, reiterationNumber),
      this.buildPriorityDetail(base, final),
      this.buildOriginDetail(base, final),
      this.buildLocationDetail(base, final),
      this.buildPeopleDetail(base, final),
      this.buildPlacesDetail(base),
    ].filter((d): d is string => d !== null);

    const intro = `Se actualizó ${incidentId}.`;
    const message = details.length
      ? `${intro} ${details.map((d) => d.charAt(0).toUpperCase() + d.slice(1)).join('. ')}.`
      : `${intro} Cambios guardados.`;

    if (newStatus === 'Reiteraciones' && reiterationNumber != null) {
      return { title: 'Reiteración registrada', message };
    }

    return { title: 'Incidente actualizado', message };
  }

  private abortUpdateWithoutChanges(): void {
    this.notifyNoIncidentChanges();
    this.abortLeaveAfterSave();
    this.incidentForm.markAsPristine();
    this.cdr.markForCheck();
  }

  hasPendingIncidentChanges(): boolean {
    return this.hasPendingIncidentSave();
  }

  onIncidentFormSubmit(): void {
    if (this.activeTabId() === 'new') {
      this.registerIncident();
      return;
    }
    if (!this.hasPendingIncidentChanges()) {
      this.notifyNoIncidentChanges();
      return;
    }
    this.openUpdateConfirm();
  }

  openUpdateConfirm(): void {
    this.updateConfirmOpen.set(true);
    this.cdr.markForCheck();
  }

  cancelUpdateConfirm(): void {
    this.updateConfirmOpen.set(false);
    this.cdr.markForCheck();
  }

  canReopenIncident(): boolean {
    const incident = this.activeIncident();
    if (this.activeTabId() === 'new' || !incident) return false;
    if (catalogStatusToUiStatus(String(incident.status ?? '').trim()) !== 'Cerrado') return false;
    return this.permissionService.canModuleAction('Administración', 'edit');
  }

  reopenStatusOptions(): string[] {
    return this.incidentStatuses()
      .map((s) => s.name)
      .filter((name) => {
        const ui = catalogStatusToUiStatus(name);
        return ui !== 'Cerrado' && ui !== 'Cancelado' && !this.ponalBlockedByEvent(name);
      });
  }

  openReopenDialog(): void {
    if (!this.canReopenIncident()) return;
    this.reopenReason.set('');
    this.reopenStatus.set('');
    this.reopenDialogOpen.set(true);
    this.cdr.markForCheck();
  }

  cancelReopen(): void {
    if (this.reopenInFlight()) return;
    this.reopenDialogOpen.set(false);
    this.cdr.markForCheck();
  }

  confirmReopen(): void {
    const incident = this.activeIncident();
    const reason = this.reopenReason().trim();
    const status = this.reopenStatus();
    if (!incident || !reason || !status || this.reopenInFlight()) return;
    const incidentId = incident.id;
    this.reopenInFlight.set(true);
    this.incidentService.reopenIncident(incidentId, status, reason).subscribe({
      next: (saved) => {
        this.reopenInFlight.set(false);
        this.reopenDialogOpen.set(false);
        const agency = this.authService.currentUser()?.agency ?? 'CSJ';
        this.openIncidentTabs.update((tabs) => tabs.map((t) => (t.id === incidentId ? saved : t)));
        this.setupStatusDropdownForEdit(agency, saved.status);
        this.populateFormWithState(saved);
        this.clearAgregarComentario();
        this.refreshIncidentFromServer(incidentId);
        this.refreshWorkflowGestion(incidentId);
        this.configService.getAuditLogs().catch(() => void 0);
        const savedUiStatus = catalogStatusToUiStatus(String(saved.status ?? '').trim());
        if (shouldNavigateToMedidasTab(savedUiStatus)) this.applyDetailTab('medidas');
        this.notificationService.addNotification(
          'Incidente reabierto',
          `Se reabrió #${incidentId} en «${savedUiStatus}».`,
          incidentId,
        );
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.reopenInFlight.set(false);
        const msg =
          err?.error?.error?.message || err?.error?.message || 'No se pudo reabrir el incidente.';
        this.notificationService.addNotification('Error al reabrir', msg, incidentId);
        this.cdr.markForCheck();
      },
    });
  }

  confirmUpdateIncident(): void {
    this.updateConfirmOpen.set(false);
    if (!this.hasPendingIncidentChanges()) {
      this.abortUpdateWithoutChanges();
      return;
    }
    void this.saveMedidasThenUpdateIncident();
    this.cdr.markForCheck();
  }

  private hasPendingNewIncidentDraft(): boolean {
    if (this.activeTabId() !== 'new' || !this.incidentForm.dirty) return false;
    const v = this.incidentForm.getRawValue();
    if (String(v.event_id || '').trim() || String(v.location || '').trim()) return true;
    if (String(v.agregarComentario || '').trim()) return true;
    if (this.involvedPeople.length > 0) return true;
    if (this.involvedPlaces.length > 0) return true;
    if (this.involvedVehicles.length > 0) return true;
    return false;
  }

  private shouldConfirmLeave(): boolean {
    const tabId = this.activeTabId();
    if (!tabId) return false;
    if (tabId === 'new') return this.hasPendingNewIncidentDraft();
    return this.hasPendingIncidentSave();
  }

  private requestLeaveOr(action: () => void): void {
    if (!this.shouldConfirmLeave()) {
      action();
      return;
    }
    this.pendingLeaveAction = action;
    this.leaveConfirmForNewTab.set(this.activeTabId() === 'new');
    this.leaveExitConfirmStep.set(false);
    this.leaveConfirmChanges.set(this.buildLeaveConfirmSummary());
    this.leaveConfirmOpen.set(true);
    this.cdr.markForCheck();
  }

  cancelLeaveConfirm(): void {
    this.pendingLeaveAction = null;
    this.leaveAfterSave = false;
    this.leaveConfirmOpen.set(false);
    this.leaveConfirmForNewTab.set(false);
    this.leaveExitConfirmStep.set(false);
    this.leaveConfirmChanges.set([]);
    this.cdr.markForCheck();
  }

  askConfirmLeaveExit(): void {
    this.leaveExitConfirmStep.set(true);
    this.cdr.markForCheck();
  }

  discardLeaveAndContinue(): void {
    const action = this.pendingLeaveAction;
    this.pendingLeaveAction = null;
    this.leaveAfterSave = false;
    this.leaveConfirmOpen.set(false);
    this.leaveConfirmForNewTab.set(false);
    this.leaveExitConfirmStep.set(false);
    this.leaveConfirmChanges.set([]);
    this.incidentForm.markAsPristine();
    this.medidasPanel?.discardPendingChanges();
    this.medidasPendingChanges.set(false);
    action?.();
    this.cdr.markForCheck();
  }

  saveAndLeave(): void {
    this.leaveAfterSave = true;
    if (this.activeTabId() === 'new') {
      this.registerIncident();
      return;
    }
    void this.saveMedidasThenUpdateIncident();
  }

  private async saveMedidasThenUpdateIncident(): Promise<void> {
    const panel = this.medidasPanel;
    if (panel?.hasPendingChanges()) {
      const ok = await panel.savePendingChanges();
      if (!ok) {
        this.abortLeaveAfterSave();
        this.cdr.markForCheck();
        return;
      }
      this.medidasPendingChanges.set(false);
    }

    if (this.hasPendingIncidentSave()) {
      this.updateIncident();
      return;
    }

    this.completePendingLeaveAfterSave();
  }

  private completePendingLeaveAfterSave(): void {
    if (!this.leaveAfterSave) return;
    this.leaveAfterSave = false;
    this.leaveConfirmOpen.set(false);
    this.leaveConfirmForNewTab.set(false);
    this.leaveExitConfirmStep.set(false);
    this.leaveConfirmChanges.set([]);
    const action = this.pendingLeaveAction;
    this.pendingLeaveAction = null;
    action?.();
    this.cdr.markForCheck();
  }

  private abortLeaveAfterSave(): void {
    this.leaveAfterSave = false;
  }

  setDetailTab(tab: 'detalle' | 'medidas') {
    if (this.detailTab() === tab) return;
    this.applyDetailTab(tab);
  }

  private applyDetailTab(tab: 'detalle' | 'medidas') {
    if (tab === 'medidas') {
      this.medidasEngaged = true;
    }
    this.detailTab.set(tab);
    if (tab === 'detalle') {
      this.destroyMap();
      setTimeout(() => {
        const incident = this.activeIncident();
        const parsed =
          parseIncidentCoords(
            this.incidentForm.get('lat')?.value,
            this.incidentForm.get('lng')?.value,
          ) ??
          this.trustedIncidentCoords ??
          parseIncidentCoords(incident?.lat, incident?.lng);
        this.initMap(parsed?.lat, parsed?.lng).catch(() => void 0);
      }, 0);
    }
    this.cdr.markForCheck();
  }

  private requiresMedidasForSave(
    statusValue: string,
    gestion?: GestionSnapshot | null,
  ): boolean {
    const ui = catalogStatusToUiStatus(String(statusValue ?? '').trim());
    if (ui === 'Cerrado') return requiresMedidasBeforeClose(gestion);
    return false;
  }

  refreshWorkflowGestion(incidentId: string): void {
    if (!isCsjMedidasWorkflow(this.currentAgency())) {
      this.workflowGestion.set(null);
      return;
    }
    this.http
      .get<{
        gestion: {
          codigo_oficio?: string;
          tramite_destino?: string;
          resolucion_cerrem?: string;
          fecha_cerrem?: string;
          ID_riesgo?: number;
          nivel_riesgo?: string;
        } | null;
      }>(`/api/incidents/${incidentId}/medidas`)
      .subscribe({
        next: ({ gestion }) => {
          this.workflowGestion.set(gestion ?? null);
          this.cdr.markForCheck();
        },
        error: () => {
          this.workflowGestion.set(null);
          this.cdr.markForCheck();
        },
      });
  }

  onMedidasAsignadasGuardadas(incidentId: string, saveDelta?: string): void {
    this.refreshWorkflowGestion(incidentId);
    this.notificationService.addNotification(
      'Medidas guardadas',
      this.medidasSavedNotificationMessage(
        incidentId,
        'Las medidas de seguridad quedaron registradas en la gestión UNP.',
        saveDelta,
      ),
    );
    this.cdr.markForCheck();
  }

  private hasAssignedMedidas(incidentId: string) {
    return this.http.get<{
      gestion: {
        codigo_oficio?: string;
        tramite_destino?: string;
        resolucion_cerrem?: string;
        ID_riesgo?: number;
        nivel_riesgo?: string;
      } | null;
      medidas: unknown[];
    }>(`/api/incidents/${incidentId}/medidas`);
  }

  closeIncidentTab(idToClose: string, event: MouseEvent) {
    event.stopPropagation();
    const doClose = () => this.applyCloseIncidentTab(idToClose);
    if (this.activeTabId() === idToClose && this.hasPendingIncidentSave()) {
      this.requestLeaveOr(doClose);
      return;
    }
    doClose();
  }

  private applyCloseIncidentTab(idToClose: string): void {
    const tabs = this.openIncidentTabs();
    const index = tabs.findIndex((t) => t.id === idToClose);
    if (this.activeTabId() === idToClose) {
      const nextTabId =
        tabs[index - 1]?.id ?? tabs[index + 1]?.id ?? (this.showNewIncidentTab() ? 'new' : null);
      this.activeTabId.set(nextTabId);
    }
    this.openIncidentTabs.update((t) => t.filter((tab) => tab.id !== idToClose));
  }

  closeNewIncidentTab(event?: MouseEvent) {
    event?.stopPropagation();
    const doClose = () => this.applyCloseNewIncidentTab();
    if (this.activeTabId() === 'new' && this.hasPendingNewIncidentDraft()) {
      this.requestLeaveOr(doClose);
      return;
    }
    doClose();
  }

  private applyCloseNewIncidentTab(): void {
    this.showNewIncidentTab.set(false);
    this.newIncidentFormState.set(null);
    this.incidentForm.markAsPristine();
    if (this.activeTabId() === 'new') {
      this.activeTabId.set(this.openIncidentTabs().at(-1)?.id ?? null);
    }
  }

  private noteAuthor(): string {
    return this.authService.currentUser()?.name ?? 'Operador';
  }

  private loadCommentsHistory(storedComments?: string, legacyDetails?: string): void {
    const operator = this.historyFallbackAuthor();
    const chronological = enrichCommentAuthors(
      buildCommentHistoryView(storedComments, legacyDetails),
      operator,
    );
    this.commentsHistory.set([...chronological].reverse());
  }

  private beginIncidentHydrate(): void {
    this.userEditedSinceHydrate = false;
    this.incidentFieldsDirty.set(false);
    this.hydratingIncidentForm = true;
    this.locationFieldsEditedByUser = false;
    if (this.hydrateLookupTimer) clearTimeout(this.hydrateLookupTimer);
    this.hydrateLookupTimer = setTimeout(() => {
      this.hydratingIncidentForm = false;
      this.hydrateLookupTimer = null;
      this.restoreHydratedIncidentFields();
    }, 1800);
  }

  private rememberTrustedIncidentCoords(
    lat: unknown,
    lng: unknown,
    location?: unknown,
  ): void {
    this.trustedIncidentCoords = parseIncidentCoords(lat, lng);
    this.trustedLocationText = String(location ?? '').trim().toLowerCase();
  }

  private applyTrustedIncidentCoords(lat: number, lng: number): void {
    this.locationCoordSync.runPatch(() => {
      this.incidentForm.patchValue(
        { lat: roundCoord(lat), lng: roundCoord(lng) },
        { emitEvent: false },
      );
    });
    this.markLocationCoordsSynced();
    void this.syncMapToCoords(lat, lng);
  }

  private restoreHydratedIncidentFields(): void {
    if (this.userEditedSinceHydrate) {
      this.cdr.detectChanges();
      return;
    }
    if (!this.locationFieldsEditedByUser) {
      const trusted = this.trustedIncidentCoords;
      if (trusted) this.applyTrustedIncidentCoords(trusted.lat, trusted.lng);
    }
    this.applyServerExpedienteUrls(this.trustedExpedientePeople, false);
    this.applyTrustedInvolvedPlaces();
    this.applyTrustedInvolvedVehicles();
    const incidentId = this.activeTabId();
    if (incidentId && incidentId !== 'new') this.scheduleFormSyncAfterStable(incidentId);
    this.cdr.detectChanges();
  }

  private refreshIncidentFromServer(incidentId: string): void {
    this.incidentService.fetchIncident(incidentId).subscribe({
      next: (fresh) => {
        if (this.activeTabId() !== incidentId) return;
        const keepFormEdits = this.userEditedSinceHydrate;
        this.incidentService.incidents.update((list) =>
          list.map((i) =>
            i.id === fresh.id
              ? {
                  ...i,
                  ...fresh,
                  involvedPlaces: fresh.involvedPlaces?.length
                    ? fresh.involvedPlaces
                    : i.involvedPlaces,
                  involvedVehicles: fresh.involvedVehicles?.length
                    ? fresh.involvedVehicles
                    : i.involvedVehicles,
                }
              : i,
          ),
        );
        this.openIncidentTabs.update((tabs) =>
          tabs.map((t) =>
            t.id === fresh.id
              ? {
                  ...t,
                  ...fresh,
                  involvedPlaces: fresh.involvedPlaces?.length
                    ? fresh.involvedPlaces
                    : t.involvedPlaces,
                  involvedVehicles: fresh.involvedVehicles?.length
                    ? fresh.involvedVehicles
                    : t.involvedVehicles,
                }
              : t,
          ),
        );
        if (keepFormEdits) return;
        this.populateFormWithState({
          ...fresh,
          involvedPlaces: fresh.involvedPlaces?.length
            ? fresh.involvedPlaces
            : this.trustedInvolvedPlaces,
          involvedVehicles: fresh.involvedVehicles?.length
            ? fresh.involvedVehicles
            : this.trustedInvolvedVehicles,
        });
        this.restoreHydratedIncidentFields();
        setTimeout(() => {
          if (this.activeTabId() !== incidentId) return;
          this.restoreHydratedIncidentFields();
        }, 700);
      },
    });
  }

  private populateInvolvedPeople(people: InvolvedPerson[]): void {
    this.involvedPeople.clear();
    for (const p of people) {
      this.involvedPeople.push(this.buildPersonGroup(p));
    }
    this.personLastLookupKey.clear();
    this.involvedPeople.controls.forEach((ctrl, index) => {
      const group = ctrl as FormGroup;
      const digits = String(group.get('documentId')?.value ?? '').replace(/\D/g, '');
      const phone = this.normalizePhone(String(group.get('contact')?.value ?? ''));
      if (digits.length >= 5) this.personLastLookupKey.set(index, `doc:${digits}`);
      else if (phone.length >= 7) this.personLastLookupKey.set(index, `phone:${phone}`);
    });
  }

  private normalizeInvolvedPlaces(places: InvolvedPlace[] | undefined | null): InvolvedPlace[] {
    return (places ?? [])
      .map((p) => ({
        id: p.id,
        name: String(p.name ?? '').trim(),
        address: String(p.address ?? '').trim(),
        departmentId: this.normalizePositiveId(p.departmentId),
        municipalityId: this.normalizePositiveId(p.municipalityId),
        contact: String(p.contact ?? '').trim(),
        roleId: this.normalizePositiveId(p.roleId) ?? undefined,
        comments: String(p.comments ?? '').trim(),
      }))
      .filter((p) => p.name || p.address || p.contact || p.comments || p.roleId != null);
  }

  private normalizeInvolvedVehicles(
    vehicles: InvolvedVehicle[] | undefined | null,
  ): InvolvedVehicle[] {
    return (vehicles ?? [])
      .map((v) => ({
        plate: String(v.plate ?? '')
          .trim()
          .toUpperCase(),
        role: String(v.role ?? '').trim() as VehicleRole,
        make: String(v.make ?? '').trim(),
        model: String(v.model ?? '').trim(),
        color: String(v.color ?? '').trim(),
        details: String(v.details ?? '').trim(),
      }))
      .filter((v) => v.plate || v.role || v.make || v.model || v.color || v.details);
  }

  private populateInvolvedPlaces(places: InvolvedPlace[]): void {
    this.involvedPlaces.clear();
    this.placeMunicipalities.set(new Map());
    this.placeMunicipalitiesLoaded.set(new Map());
    this.detachPlaceDepartmentWatchers();
    if (!places.length) {
      this.involvedPlaces.push(this.createPlaceGroup());
      this.attachPlaceDepartmentWatcher(0);
      this.involvedListsEpoch.update((n) => n + 1);
      this.cdr.markForCheck();
      return;
    }
    places.forEach((pl, index) => {
      const group = this.buildPlaceGroup(pl);
      this.involvedPlaces.push(group);
      this.writePlaceGroupValues(group, pl);
      this.loadPlaceMunicipalitiesForRow(index, pl.departmentId, pl.municipalityId).catch(
        () => void 0,
      );
    });
    this.reattachPlaceDepartmentWatchers();
    this.involvedListsEpoch.update((n) => n + 1);
    this.cdr.markForCheck();
  }

  private populateInvolvedVehicles(vehicles: InvolvedVehicle[]): void {
    this.involvedVehicles.clear();
    this.vehicleLastLookupPlate.clear();
    vehicles.forEach((v, index) => {
      this.involvedVehicles.push(
        this.fb.group({
          plate: [v.plate ?? '', this.validateOptionalPlate],
          role: [(v.role || '') as VehicleRole | ''],
          make: [v.make ?? ''],
          model: [v.model ?? ''],
          color: [v.color ?? ''],
          details: [v.details ?? ''],
        }),
      );
      const plate = String(v.plate || '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
      if (plate.length >= 5) this.vehicleLastLookupPlate.set(index, plate);
    });
    this.involvedListsEpoch.update((n) => n + 1);
    this.cdr.markForCheck();
  }

  private applyTrustedInvolvedPlaces(): void {
    const trusted = this.trustedInvolvedPlaces;
    if (!trusted.length || this.userEditedSinceHydrate) return;
    if (this.involvedPlaces.length !== trusted.length) {
      this.populateInvolvedPlaces(trusted);
      return;
    }
    trusted.forEach((place, index) => {
      const group = this.involvedPlaces.at(index);
      if (!(group instanceof FormGroup)) return;
      const patch: Partial<InvolvedPlace> = {};
      if (!String(group.get('name')?.value ?? '').trim() && place.name) patch.name = place.name;
      if (!String(group.get('address')?.value ?? '').trim() && place.address) {
        patch.address = place.address;
      }
      if (!String(group.get('contact')?.value ?? '').trim() && place.contact) {
        patch.contact = place.contact;
      }
      if (!String(group.get('comments')?.value ?? '').trim() && place.comments) {
        patch.comments = place.comments;
      }
      if (this.normalizePositiveId(group.get('roleId')?.value) == null && place.roleId != null) {
        group.get('roleId')?.setValue(this.catalogSelectValue(place.roleId), { emitEvent: false });
      }
      if (
        this.normalizePositiveId(group.get('departmentId')?.value) == null &&
        place.departmentId != null
      ) {
        group
          .get('departmentId')
          ?.setValue(this.catalogSelectValue(place.departmentId), { emitEvent: false });
      }
      if (
        this.normalizePositiveId(group.get('municipalityId')?.value) == null &&
        place.municipalityId != null
      ) {
        group
          .get('municipalityId')
          ?.setValue(this.catalogSelectValue(place.municipalityId), { emitEvent: false });
      }
      if (Object.keys(patch).length) {
        group.patchValue(patch, { emitEvent: false });
        const deptId = this.normalizePositiveId(group.get('departmentId')?.value);
        const muniId = this.normalizePositiveId(group.get('municipalityId')?.value);
        if (deptId != null) {
          this.loadPlaceMunicipalitiesForRow(index, deptId, muniId).catch(() => void 0);
        }
      }
    });
    this.involvedListsEpoch.update((n) => n + 1);
    this.cdr.markForCheck();
  }

  private applyTrustedInvolvedVehicles(): void {
    const trusted = this.trustedInvolvedVehicles;
    if (!trusted.length) return;
    if (this.involvedVehicles.length === 0) {
      this.populateInvolvedVehicles(trusted);
      return;
    }
    trusted.forEach((vehicle, index) => {
      const group = this.involvedVehicles.at(index);
      if (!(group instanceof FormGroup)) return;
      const patch: Partial<InvolvedVehicle> = {};
      if (!String(group.get('plate')?.value ?? '').trim() && vehicle.plate) {
        patch.plate = vehicle.plate;
      }
      if (!String(group.get('role')?.value ?? '').trim() && vehicle.role) patch.role = vehicle.role;
      if (!String(group.get('make')?.value ?? '').trim() && vehicle.make) patch.make = vehicle.make;
      if (!String(group.get('model')?.value ?? '').trim() && vehicle.model) {
        patch.model = vehicle.model;
      }
      if (!String(group.get('color')?.value ?? '').trim() && vehicle.color) {
        patch.color = vehicle.color;
      }
      if (!String(group.get('details')?.value ?? '').trim() && vehicle.details) {
        patch.details = vehicle.details;
      }
      if (Object.keys(patch).length) group.patchValue(patch, { emitEvent: false });
    });
  }

  private applyServerExpedienteUrls(people: InvolvedPerson[], overwriteEmptyOnly = false): void {
    people.forEach((person, index) => {
      const group = this.involvedPeople.at(index);
      if (!(group instanceof FormGroup)) return;
      const url = String(person.comentarios || person.details || '').trim();
      if (!url) return;
      const ctrl = group.get('comentarios');
      if (!ctrl) return;
      const current = String(ctrl.value ?? '').trim();
      if (overwriteEmptyOnly && current) return;
      if (current === url) return;
      ctrl.setValue(url, { emitEvent: false });
    });
  }

  private clearAgregarComentario(): void {
    this.incidentForm.patchValue({ agregarComentario: '' }, { emitEvent: false });
  }

  registerIncident() {
    if (this.incidentSaveInFlight) return;
    this.incidentSaveInFlight = true;
    void this.prepareIncidentCoordsForSave().then((coordsOk) => {
      if (!coordsOk) {
        this.incidentSaveInFlight = false;
        this.abortLeaveAfterSave();
        this.cdr.markForCheck();
        return;
      }

      const newIncident = this.buildNewIncidentFromForm();
      if (!newIncident) {
        this.incidentSaveInFlight = false;
        this.abortLeaveAfterSave();
        return;
      }

      this.incidentService.createIncident(newIncident).subscribe({
        next: (saved) => {
          this.incidentSaveInFlight = false;
          this.incidentService.fetchIncident(saved.id).subscribe({
            next: (fresh) =>
              this.finalizeNewIncident({ ...saved, ...fresh, details: '' }),
            error: () => this.finalizeNewIncident({ ...saved, details: '' }),
          });
        },
        error: (err) => {
          this.incidentSaveInFlight = false;
          this.abortLeaveAfterSave();
          this.incidentService.handleCreateError(err);
          this.cdr.markForCheck();
        },
      });
    });
  }

  private isCommentRequired(): boolean {
    return this.activeTabId() === 'new' || this.requiresReiteracionCommentOnSave();
  }

  private isCommentMissing(): boolean {
    return this.isCommentRequired() && !String(this.incidentForm.get('agregarComentario')?.value ?? '').trim();
  }

  fieldRequiredError(controlName: string): boolean {
    const ctrl = this.incidentForm.get(controlName);
    return !!ctrl && ctrl.hasError('required') && (ctrl.touched || ctrl.dirty);
  }

  commentRequiredError(): boolean {
    const ctrl = this.incidentForm.get('agregarComentario');
    return this.isCommentMissing() && !!ctrl && (ctrl.touched || ctrl.dirty);
  }

  personRequiredError(index: number, field: string): boolean {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return false;
    const ctrl = group.get(field);
    if (!ctrl || !(ctrl.touched || ctrl.dirty)) return false;
    if (field === 'cargoId') {
      return this.isPersonJudgeRole(index) && this.normalizePositiveId(ctrl.value) == null;
    }
    return ctrl.hasError('required') || (ctrl.invalid && (ctrl.value == null || ctrl.value === ''));
  }

  private scrollToFirstRequiredError(): void {
    queueMicrotask(() => {
      const el = document.querySelector('app-incident-list .border-red-500');
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }

  private validateBeforeSave(options?: {
    requireSolicitante?: boolean;
    requireLugar?: boolean;
  }): boolean {
    this.incidentForm.markAllAsTouched();
    this.involvedPeople.markAllAsTouched();
    this.involvedPlaces.markAllAsTouched();
    if (this.isCommentMissing()) {
      this.incidentForm.get('agregarComentario')?.markAsTouched();
    }
    if (options?.requireSolicitante && this.involvedPeople.length === 0) {
      this.involvedPeople.push(this.createPersonGroup());
      this.involvedPeople.markAllAsTouched();
    }
    if (options?.requireLugar && this.involvedPlaces.length === 0) {
      this.involvedPlaces.push(this.createPlaceGroup());
      this.attachPlaceDepartmentWatcher(0);
      this.involvedPlaces.markAllAsTouched();
    }

    const incompletePeople = this.involvedPeople.controls.some((g) => {
      const group = g as FormGroup;
      return this.isPersonRowPartiallyFilled(group) && !this.isPersonRowSaveable(group);
    });
    const incompletePlaces = this.involvedPlaces.controls.some((g) => {
      const group = g as FormGroup;
      return this.isPlaceRowPartiallyFilled(group) && !this.isPlaceRowSaveable(group);
    });
    const missingPeople = !!options?.requireSolicitante && this.involvedPeopleForSave().length === 0;
    const missingPlaces = !!options?.requireLugar && this.involvedPlacesForSave().length === 0;

    if (
      this.incidentForm.invalid ||
      this.isCommentMissing() ||
      incompletePeople ||
      incompletePlaces ||
      missingPeople ||
      missingPlaces
    ) {
      this.notificationService.addNotification('No se puede guardar', this.describeFormErrors());
      this.scrollToFirstRequiredError();
      this.cdr.markForCheck();
      return false;
    }
    return true;
  }

  private resolveFormPriority(formValue: {
    priority_id?: string | null;
    priority?: string | null;
  }): IncidentPriority {
    const value = String(formValue.priority_id ?? formValue.priority ?? '').trim();
    if (value === 'Baja' || value === 'Media' || value === 'Alta' || value === 'Crítica') {
      return value;
    }
    return 'Media';
  }

  private buildNewIncidentFromForm(): Incident | null {
    if (!this.validateBeforeSave({ requireSolicitante: true, requireLugar: true })) {
      return null;
    }

    this.pruneEmptyInvolvedEntries();
    if (this.involvedPeopleForSave().length === 0) {
      if (this.involvedPeople.length === 0) {
        this.involvedPeople.push(this.createPersonGroup());
      }
      this.involvedPeople.markAllAsTouched();
      this.notificationService.addNotification(
        'No se puede guardar',
        'Complete al menos un solicitante. Solo segundo nombre y segundo apellido son opcionales.',
      );
      this.cdr.markForCheck();
      return null;
    }
    if (this.involvedPlacesForSave().length === 0) {
      if (this.involvedPlaces.length === 0) {
        this.involvedPlaces.push(this.createPlaceGroup());
        this.attachPlaceDepartmentWatcher(0);
      }
      this.involvedPlaces.markAllAsTouched();
      this.notificationService.addNotification(
        'No se puede guardar',
        'Complete al menos un lugar asociado (rol, departamento y municipio).',
      );
      this.cdr.markForCheck();
      return null;
    }

    const formValue = this.incidentForm.getRawValue();
    const draft = String(formValue.agregarComentario ?? '').trim();
    if (!draft) {
      this.incidentForm.get('agregarComentario')?.markAsTouched();
      this.notificationService.addNotification(
        'No se puede guardar',
        'Escriba un comentario en «Agregar comentario».',
      );
      this.cdr.markForCheck();
      return null;
    }

    const comments = draft;
    const selectedType = this.incidentTypes().find((t) => t.name === formValue.event_id);
    const formPriority = this.resolveFormPriority(formValue);

    return {
      id: '',
      timestamp: new Date().toLocaleString('es-CO', {
        dateStyle: 'short',
        timeStyle: 'short',
      }),
      status: (formValue.status || this.defaultStatusName()) as IncidentStatus,
      event_id: selectedType?.id ?? formValue.event_id ?? '',
      incident_type_id: selectedType?.id,
      priority_id: formPriority,
      origin: formValue.origin ?? '',
      phone: formValue.phone ?? '',
      location: formValue.location ?? '',
      departmentId: this.normalizePositiveId(formValue.departmentId),
      municipalityId: this.normalizePositiveId(formValue.municipalityId),
      lat: parseIncidentCoords(formValue.lat, formValue.lng)?.lat ?? 0,
      lng: parseIncidentCoords(formValue.lat, formValue.lng)?.lng ?? 0,
      details: '',
      comments,
      type: selectedType?.name ?? formValue.event_id ?? '',
      priority: formPriority,
      operator: this.noteAuthor(),
      ani: formValue.phone ?? 'N/A',
      locationPhoneNumber: this.resolveLocationPhoneForSave(formValue.locationPhoneNumber),
      locationRequestId: this.locationService.getLastLocationRequestId() ?? undefined,
      locationSolicitudId: this.locationService.getLastLocationSolicitudId() ?? undefined,
      involvedPeople: this.involvedPeopleForSave(),
      involvedPlaces: this.involvedPlacesForSave(),
      involvedVehicles: this.involvedVehiclesForSave(),
    };
  }

  private finalizeNewIncident(saved: Incident): void {
    this.notificationService.addNotification(
      'Incidente Registrado',
      `Se creó el incidente #${saved.id}.`,
      saved.id,
    );
    this.showNewIncidentTab.set(false);
    this.newIncidentFormState.set(null);

    // Asegurar que aparezca en la lista aunque falle el socket en tiempo real.
    this.incidentService.incidents.update((list) => {
      if (list.some((i) => i.id === saved.id)) {
        return list.map((i) => (i.id === saved.id ? { ...i, ...saved } : i));
      }
      return [saved, ...list];
    });

    if (this.openIncidentTabs().some((tab) => tab.id === saved.id)) {
      this.openIncidentTabs.update((tabs) =>
        tabs.map((t) => (t.id === saved.id ? { ...t, ...saved } : t)),
      );
    } else if (this.openIncidentTabs().length < this.MAX_TABS) {
      this.openIncidentTabs.update((tabs) => [...tabs, saved]);
    }

    this.applyActiveTab(saved.id);
    this.newIncidentFormState.set(null);
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    this.setupStatusDropdownForEdit(agency, saved.status);
    this.populateFormWithState(saved);
    this.clearAgregarComentario();
    this.refreshWorkflowGestion(saved.id);
    this.configService.getAuditLogs().catch(() => void 0);
    this.medidasPendingChanges.set(false);
    this.medidasEngaged = false;
    this.scheduleFormSyncAfterStable(saved.id);
    this.completePendingLeaveAfterSave();
    this.cdr.markForCheck();
  }

  updateIncident() {
    this.pruneEmptyInvolvedEntries();

    if (!this.activeIncident() || !this.canEdit()) {
      this.abortLeaveAfterSave();
      return;
    }

    if (!this.hasPendingIncidentChanges()) {
      this.abortUpdateWithoutChanges();
      return;
    }

    if (!this.validateBeforeSave({ requireSolicitante: true, requireLugar: true })) {
      this.abortLeaveAfterSave();
      return;
    }

    const updatedData = this.incidentForm.getRawValue();
    const incidentId = this.activeIncident()!.id;

    const targetStatus = catalogStatusToUiStatus(String(updatedData.status ?? ''));
    const agency = this.authService.currentUser()?.agency ?? 'CSJ';
    const savedStatus = catalogStatusToUiStatus(
      String(this.activeIncident()?.status ?? '').trim(),
    );

    if (
      isCsjMedidasWorkflow(agency) &&
      targetStatus === 'Reiteraciones' &&
      savedStatus !== 'Reiteraciones' &&
      !String(updatedData.agregarComentario ?? '').trim()
    ) {
      this.detailTab.set('detalle');
      this.incidentForm.get('agregarComentario')?.markAsTouched();
      this.scrollToAgregarComentario();
      this.notificationService.addNotification(
        'Comentario obligatorio',
        'Escriba la reiteración en «Agregar comentario» antes de actualizar el incidente.',
      );
      this.abortLeaveAfterSave();
      this.cdr.markForCheck();
      return;
    }

    if (isCsjMedidasWorkflow(agency) && targetStatus === 'En gestión Ponal' && !isEventoPonal(this.currentEventName())) {
      this.detailTab.set('detalle');
      this.notificationService.addNotification(
        'Estado no permitido',
        '«En gestión Ponal» solo está disponible para solicitudes de medidas de seguridad de funcionarios o de sedes judiciales.',
      );
      this.abortLeaveAfterSave();
      this.cdr.markForCheck();
      return;
    }

    if (isCsjMedidasWorkflow(agency)) {
      this.hasAssignedMedidas(incidentId).subscribe({
        next: ({ gestion, medidas }) => {
          const gestionRecord = gestion as GestionSnapshot | null;
          if (
            targetStatus === 'En gestión Ponal' &&
            !isCsjStatusChoiceAllowed(savedStatus, targetStatus, gestionRecord)
          ) {
            this.detailTab.set('medidas');
            this.notificationService.addNotification(
              'No se puede guardar',
              'Riesgo Ordinario: cierre el incidente en «Cerrado» sin medidas de seguridad.',
            );
            this.abortLeaveAfterSave();
            this.cdr.markForCheck();
            return;
          }
          if (this.requiresMedidasForSave(targetStatus, gestionRecord) && !medidas?.length) {
            this.detailTab.set('medidas');
            this.notificationService.addNotification(
              'No se puede guardar',
              targetStatus === 'Cerrado'
                ? 'Riesgo Extraordinario: asigne al menos una medida de seguridad antes de cerrar.'
                : 'Complete la información en la pestaña Medidas antes de actualizar el incidente.',
            );
            this.abortLeaveAfterSave();
            this.cdr.markForCheck();
            return;
          }
          this.commitIncidentUpdate();
        },
        error: () => {
          if (this.requiresMedidasForSave(targetStatus, this.workflowGestion())) {
            this.detailTab.set('medidas');
            this.notificationService.addNotification(
              'No se puede guardar',
              'Complete la información en la pestaña Medidas.',
            );
            this.abortLeaveAfterSave();
            this.cdr.markForCheck();
          } else {
            this.commitIncidentUpdate();
          }
        },
      });
      return;
    }

    if (this.requiresMedidasForSave(String(updatedData.status ?? ''))) {
      this.hasAssignedMedidas(incidentId).subscribe({
        next: ({ medidas }) => {
          if (!medidas?.length) {
            this.detailTab.set('medidas');
            this.notificationService.addNotification(
              'No se puede guardar',
              'Debe asignar al menos una medida de seguridad antes de actualizar el incidente.',
            );
            this.abortLeaveAfterSave();
            this.cdr.markForCheck();
            return;
          }
          this.commitIncidentUpdate();
        },
        error: () => {
          this.detailTab.set('medidas');
          this.notificationService.addNotification(
            'No se puede guardar',
            'Debe asignar al menos una medida de seguridad antes de actualizar el incidente.',
          );
          this.abortLeaveAfterSave();
          this.cdr.markForCheck();
        },
      });
      return;
    }

    this.commitIncidentUpdate();
  }

  private commitIncidentUpdate() {
    void this.prepareIncidentCoordsForSave().then((coordsOk) => {
      if (!coordsOk) {
        this.abortLeaveAfterSave();
        this.cdr.markForCheck();
        return;
      }
      this.doCommitIncidentUpdate();
    });
  }

  private doCommitIncidentUpdate() {
    if (this.incidentSaveInFlight) return;
    if (!this.hasPendingIncidentChanges()) {
      this.abortUpdateWithoutChanges();
      return;
    }

    const updatedData = this.incidentForm.getRawValue();
    const incidentId = this.activeIncident()!.id;
    const base = this.activeIncident()!;
    const draftComment = String(updatedData.agregarComentario ?? '').trim();
    // Solo el borrador nuevo: el backend inserta una fila. Enviar el historial
    // completo provocaba duplicados (formatos distintos FE/BD).

    const selectedType = this.incidentTypes().find((t) => t.name === updatedData.event_id);
    const formPriority = this.resolveFormPriority(updatedData);
    const finalData: Incident = {
      ...base,
      status: catalogStatusToUiStatus(
        String(updatedData.status || this.defaultStatusName()),
      ) as IncidentStatus,
      event_id: selectedType?.id ?? updatedData.event_id ?? '',
      incident_type_id: selectedType?.id,
      priority_id: formPriority,
      origin: updatedData.origin ?? '',
      phone: updatedData.phone ?? '',
      location: updatedData.location ?? '',
      departmentId: this.normalizePositiveId(updatedData.departmentId),
      municipalityId: this.normalizePositiveId(updatedData.municipalityId),
      lat: parseIncidentCoords(updatedData.lat, updatedData.lng)?.lat ?? 0,
      lng: parseIncidentCoords(updatedData.lat, updatedData.lng)?.lng ?? 0,
      ani: updatedData.phone ?? base.ani ?? 'N/A',
      locationPhoneNumber: this.resolveLocationPhoneForSave(updatedData.locationPhoneNumber),
      details: '',
      comments: draftComment,
      type: selectedType?.name ?? updatedData.event_id ?? '',
      priority: formPriority,
      involvedPeople: this.involvedPeopleForSave(),
      involvedPlaces: this.involvedPlacesForSave(),
      involvedVehicles: this.involvedVehiclesForSave(),
      editVersion: this.formEditVersion ?? undefined,
    };
    this.incidentSaveInFlight = true;
    this.incidentService.updateIncident(
      finalData,
      (saved) => {
      this.incidentSaveInFlight = false;
      const savedUiStatus = catalogStatusToUiStatus(String(saved.status ?? '').trim());
      const requestedUiStatus = catalogStatusToUiStatus(String(finalData.status ?? '').trim());
      const statusKept = requestedUiStatus !== savedUiStatus;
      const reiterationNumber =
        savedUiStatus === 'Reiteraciones' && draftComment
          ? this.reiteracionesCount(base) + 1
          : undefined;
      const notice = this.buildIncidentUpdateNotification(
        incidentId,
        base,
        statusKept ? { ...finalData, status: saved.status } : finalData,
        draftComment,
        reiterationNumber,
      );
      const agency = this.authService.currentUser()?.agency ?? 'CSJ';
      this.openIncidentTabs.update((tabs) => tabs.map((t) => (t.id === incidentId ? saved : t)));
      this.setupStatusDropdownForEdit(agency, saved.status);
      this.populateFormWithState(saved);
      const savedLat = Number(saved.lat);
      const savedLng = Number(saved.lng);
      if (hasValidIncidentCoords(savedLat, savedLng)) {
        void this.syncMapToCoords(savedLat, savedLng);
      }
      this.refreshWorkflowGestion(incidentId);
      this.configService.getAuditLogs().catch(() => void 0);
      if (savedUiStatus === 'Reiteraciones') {
        this.applyDetailTab('detalle');
      } else if (shouldNavigateToMedidasTab(savedUiStatus)) {
        this.applyDetailTab('medidas');
      }
      this.notificationService.addNotification(notice.title, notice.message, incidentId);
      if (statusKept) {
        this.notificationService.addNotification(
          'Estado conservado',
          `Se guardó la información de «${requestedUiStatus}». ${incidentId} se mantiene en «${savedUiStatus}», que es la etapa más avanzada.`,
          incidentId,
        );
      }
      this.clearAgregarComentario();
      this.markFormSyncedWithServer(incidentId);
      this.completePendingLeaveAfterSave();
      this.cdr.markForCheck();
    },
      () => {
        this.incidentSaveInFlight = false;
        this.abortLeaveAfterSave();
        this.cdr.markForCheck();
      },
    );
  }

  private resetFormForNewIncident() {
    this.bumpFormSyncEpoch();
    this.selectedIncidentTypeName.set(null);
    this.lastIncidentTypeName = null;
    this.lastTypeDefaultPriority = null;
    this.priorityManuallyOverridden = false;
    this.incidentForm.reset({
      event_id: '',
      priority_id: '',
      status: this.defaultStatusName(),
      origin: '',
      phone: '',
      location: '',
      departmentId: null,
      municipalityId: null,
      lat: null,
      lng: null,
      agregarComentario: '',
    });
    const locationPhoneCtrl = this.incidentForm.get('locationPhoneNumber');
    locationPhoneCtrl?.enable({ emitEvent: false });
    locationPhoneCtrl?.setValue('', { emitEvent: false });
    locationPhoneCtrl?.disable({ emitEvent: false });
    this.incidentMunicipalities.set([]);
    this.incidentMunicipalitiesLoaded.set(false);
    this.commentsHistory.set([]);
    this.involvedPeople.clear();
    this.involvedPeople.push(this.createPersonGroup());
    this.detachPlaceDepartmentWatchers();
    this.involvedPlaces.clear();
    this.placeMunicipalities.set(new Map());
    this.placeMunicipalitiesLoaded.set(new Map());
    this.involvedPlaces.push(this.createPlaceGroup());
    this.attachPlaceDepartmentWatcher(0);
    this.involvedVehicles.clear();
    this.involvedListsEpoch.update((n) => n + 1);
    this.incidentForm.enable({ emitEvent: false });
    this.incidentForm.get('locationPhoneNumber')?.disable({ emitEvent: false });
    this.syncLastValidStatus();
    this.locationCoordSync.clearSync();
    this.trustedIncidentCoords = null;
    this.trustedLocationText = '';
    this.trustedExpedientePeople = [];
    this.trustedInvolvedPlaces = [];
    this.trustedInvolvedVehicles = [];
    this.trustedRelatedIncidentId = null;
    this.locationFieldsEditedByUser = false;
    this.locationAreaPinnedByUser = false;
  }

  private populateFormWithState(state: Partial<Incident>) {
    this.formEditVersion = typeof state.editVersion === 'number' ? state.editVersion : null;
    this.beginIncidentHydrate();
    this.bumpFormSyncEpoch();
    this.locationAreaPinnedByUser =
      state.departmentId != null || state.municipalityId != null;
    this.selectedIncidentTypeName.set(state.type || state.event_id || null);
    this.skipStatusNav = true;
    this.locationCoordSync.runPatch(() => {
      this.resetIncidentScalarControls();
    });
    const {
      comments,
      details,
      involvedPeople,
      involvedPlaces: placesState,
      involvedVehicles: vehiclesState,
      lat: stateLat,
      lng: stateLng,
      ...rest
    } = state;
    const scalarPatch = { ...rest } as Record<string, unknown>;
    delete scalarPatch['involvedPlaces'];
    delete scalarPatch['involvedVehicles'];
    delete scalarPatch['involvedPeople'];
    delete scalarPatch['involved_places'];
    delete scalarPatch['involved_vehicles'];
    delete scalarPatch['involved_people'];
    const parsedCoords = parseIncidentCoords(stateLat, stateLng);
    this.rememberTrustedIncidentCoords(
      parsedCoords?.lat,
      parsedCoords?.lng,
      state.location,
    );
    this.trustedExpedientePeople = involvedPeople ?? [];
    const incidentKey = String(state.id || '');
    if (incidentKey !== this.trustedRelatedIncidentId) {
      this.trustedInvolvedPlaces = [];
      this.trustedInvolvedVehicles = [];
      this.trustedRelatedIncidentId = incidentKey || null;
    }
    const nextPlaces = this.normalizeInvolvedPlaces(
      (placesState?.length ? placesState : null) ??
        ((state as { involved_places?: InvolvedPlace[] }).involved_places ?? []),
    );
    const nextVehicles = this.normalizeInvolvedVehicles(
      (vehiclesState?.length ? vehiclesState : null) ??
        ((state as { involved_vehicles?: InvolvedVehicle[] }).involved_vehicles ?? []),
    );
    if (nextPlaces.length) this.trustedInvolvedPlaces = nextPlaces;
    if (nextVehicles.length) this.trustedInvolvedVehicles = nextVehicles;
    this.locationCoordSync.runPatch(() => {
      this.incidentForm.patchValue(
        {
          ...scalarPatch,
          departmentId: this.catalogSelectValue(scalarPatch['departmentId']),
          municipalityId: this.catalogSelectValue(scalarPatch['municipalityId']),
          lat: parsedCoords?.lat ?? null,
          lng: parsedCoords?.lng ?? null,
          status: this.statusNameForForm(String(rest.status || '')),
          agregarComentario: '',
        },
        { emitEvent: false },
      );
    });
    this.syncLastValidStatus();
    this.loadCommentsHistory(comments, String(comments || '').trim() ? '' : details);
    if (state.type) {
      this.incidentForm.get('event_id')?.setValue(state.type, { emitEvent: false });
    }
    const typeName = state.type || null;
    this.lastIncidentTypeName = typeName;
    const selectedType = this.incidentTypes().find((t) => t.name === typeName);
    this.lastTypeDefaultPriority = selectedType?.defaultPriority ?? null;
    const savedPriority = this.resolveFormPriority({
      priority_id: state.priority_id,
      priority: state.priority,
    });
    this.priorityManuallyOverridden =
      !!savedPriority &&
      !!this.lastTypeDefaultPriority &&
      savedPriority !== this.lastTypeDefaultPriority;
    const syncIfActiveTab = () => {
      if (state.id && this.activeTabId() === state.id) {
        this.scheduleFormSyncAfterStable(state.id);
      }
    };
    if (state.departmentId) {
      void this.loadIncidentMunicipalities(state.departmentId, state.municipalityId).finally(
        syncIfActiveTab,
      );
    } else {
      syncIfActiveTab();
    }
    this.involvedPeople.clear();
    this.populateInvolvedPeople(involvedPeople ?? []);
    this.populateInvolvedPlaces(this.trustedInvolvedPlaces);
    this.populateInvolvedVehicles(this.trustedInvolvedVehicles);
    this.incidentForm.enable({ emitEvent: false });
    this.incidentForm.get('locationPhoneNumber')?.disable({ emitEvent: false });
    this.skipStatusNav = false;
    this.locationFieldsEditedByUser = false;
    if (parsedCoords) this.markLocationCoordsSynced();
    else this.locationCoordSync.clearSync();
    this.restoreHydratedIncidentFields();
    this.scheduleInvolvedCollectionsPaint(state.id);
    if (state.id && this.activeTabId() === state.id) {
      this.scheduleFormSyncAfterStable(state.id);
    }
  }

  private scheduleInvolvedCollectionsPaint(incidentId?: string): void {
    if (this.involvedPaintTimer) clearTimeout(this.involvedPaintTimer);
    this.involvedPaintTimer = setTimeout(() => {
      this.involvedPaintTimer = null;
      this.ngZone.run(() => {
        if (incidentId && this.activeTabId() !== incidentId) return;
        this.applyTrustedInvolvedPlaces();
        this.applyTrustedInvolvedVehicles();
        this.involvedListsEpoch.update((n) => n + 1);
        this.cdr.detectChanges();
      });
    }, 0);
  }

  private resetIncidentScalarControls(): void {
    const skip = new Set(['involvedPeople', 'involvedPlaces', 'involvedVehicles']);
    for (const key of Object.keys(this.incidentForm.controls)) {
      if (skip.has(key)) continue;
      this.incidentForm.get(key)?.reset(undefined, { emitEvent: false });
    }
  }

  private writePlaceGroupValues(group: FormGroup, place: InvolvedPlace): void {
    group.setValue(
      {
        name: String(place.name ?? '').trim(),
        address: String(place.address ?? '').trim(),
        departmentId: this.catalogSelectValue(place.departmentId),
        municipalityId: this.catalogSelectValue(place.municipalityId),
        contact: String(place.contact ?? '').trim(),
        roleId: this.catalogSelectValue(place.roleId),
        comments: String(place.comments ?? '').trim(),
      },
      { emitEvent: false },
    );
  }

  openIncidentEmailModal(incident: Incident): void {
    this.emailModalIncident.set(incident);
  }

  closeIncidentEmailModal(): void {
    this.emailModalIncident.set(null);
  }

  sendSingleIncidentByEmail(incident: Incident) {
    if (this.hasPendingIncidentChanges()) {
      this.notificationService.addNotification(
        'Guarde los cambios',
        'Actualice el incidente antes de enviar el correo.',
      );
      return;
    }
    this.openIncidentEmailModal(incident);
  }

  onFilterText(event: Event) {
    this.filterText.set((event.target as HTMLInputElement).value);
    this.listCurrentPage.set(1);
  }

  selectShowsPlaceholder(controlName: string): boolean {
    const value = this.incidentForm.get(controlName)?.value;
    return value == null || value === '';
  }

  involvedSelectEmpty(index: number, field: string): boolean {
    const group = this.involvedPeople.at(index);
    if (!(group instanceof FormGroup)) return true;
    const value = group.get(field)?.value;
    return value == null || value === '';
  }

  involvedPlaceSelectEmpty(index: number, field: string): boolean {
    const group = this.involvedPlaces.at(index);
    if (!(group instanceof FormGroup)) return true;
    const value = group.get(field)?.value;
    return value == null || value === '';
  }

  placeRequiredError(index: number, field: 'roleId' | 'departmentId' | 'municipalityId'): boolean {
    const group = this.involvedPlaces.at(index);
    if (!(group instanceof FormGroup)) return false;
    const ctrl = group.get(field);
    return !!ctrl && ctrl.invalid && (ctrl.touched || ctrl.dirty);
  }

  involvedVehicleSelectEmpty(index: number, field: string): boolean {
    const group = this.involvedVehicles.at(index);
    if (!(group instanceof FormGroup)) return true;
    const value = group.get(field)?.value;
    return value == null || value === '';
  }
  onFilterStatus(event: Event) {
    this.filterStatus.set((event.target as HTMLSelectElement).value);
    this.listCurrentPage.set(1);
  }

  goToListPage(page: number): void {
    const total = this.listTotalPages();
    if (page >= 1 && page <= total) {
      this.listCurrentPage.set(page);
    }
  }

  previousListPage(): void {
    this.goToListPage(this.listCurrentPage() - 1);
  }

  nextListPage(): void {
    this.goToListPage(this.listCurrentPage() + 1);
  }

  getStatusColor(status: IncidentStatus): string {
    switch (status) {
      case 'Nuevo':
        return 'bg-blue-600/80 text-blue-100';
      case 'En gestión OSEG':
        return 'bg-indigo-600/80 text-indigo-100';
      case 'En gestión UNP':
        return 'bg-purple-600/80 text-purple-100';
      case 'Reiteraciones':
        return 'bg-red-600/80 text-red-100';
      case 'En gestión Ponal':
        return 'bg-orange-600/80 text-orange-100';
      case 'Asignado':
        return 'bg-indigo-600/80 text-indigo-100';
      case 'En camino':
        return 'bg-yellow-600/80 text-yellow-100';
      case 'En proceso':
        return 'bg-orange-600/80 text-orange-100';
      case 'Resuelto':
        return 'bg-green-600/80 text-green-100';
      case 'Cerrado':
        return 'bg-gray-600/80 text-gray-200';
      case 'Cancelado':
        return 'bg-red-800/80 text-red-200';
      default:
        return 'bg-gray-500/80 text-gray-100';
    }
  }

  getPriorityColor(priority: IncidentPriority): string {
    switch (priority) {
      case 'Baja':
        return 'text-green-400';
      case 'Media':
        return 'text-yellow-400';
      case 'Alta':
        return 'text-orange-400';
      case 'Crítica':
        return 'text-red-500';
      default:
        return 'text-gray-400';
    }
  }

  ngOnDestroy() {
    this.incidentLeaveGuard.unregister();
    this.listPanelResizeObserver?.disconnect();
    this.listPanelResizeObserver = null;
    this.ngOnDestroyListPageResize?.();
    this.ngOnDestroyListPageResize = null;
    if (this.formSyncStableTimer) clearTimeout(this.formSyncStableTimer);
    if (this.hydrateLookupTimer) clearTimeout(this.hydrateLookupTimer);
    if (this.involvedPaintTimer) clearTimeout(this.involvedPaintTimer);
    this.hydratingIncidentForm = false;
    this.vehicleLookupTimers.forEach((t) => clearTimeout(t));
    this.vehicleLookupTimers.clear();
    this.vehicleLastLookupPlate.clear();
    this.personLookupTimers.forEach((t) => clearTimeout(t));
    this.personLookupTimers.clear();
    this.personLastLookupKey.clear();
    this.destroyMap();
    this.typeSub?.unsubscribe();
    this.phoneSub?.unsubscribe();
    this.statusSub?.unsubscribe();
    this.formDirtySub?.unsubscribe();
    this.incidentDeptSub?.unsubscribe();
    this.locationTextSub?.unsubscribe();
    this.locationSuggestSub?.unsubscribe();
    if (this.locationBlurTimer) {
      clearTimeout(this.locationBlurTimer);
      this.locationBlurTimer = null;
    }
    this.detachPlaceDepartmentWatchers();
  }
}

type FormFingerprint = Record<string, unknown>;

function parseFormFingerprint(fp: string): FormFingerprint | null {
  try {
    return JSON.parse(fp) as FormFingerprint;
  } catch {
    return null;
  }
}

function describeFormFingerprintChanges(
  base: FormFingerprint,
  current: FormFingerprint,
  formatDelta: (before: string, after: string, maxEach?: number) => string,
): string[] {
  const items: string[] = [];

  if (base['status'] !== current['status']) {
    items.push(`Estado (${base['status']} → ${current['status']})`);
  }
  if (base['typeKey'] !== current['typeKey']) {
    items.push(`Tipo de incidente (${String(current['typeKey'])})`);
  }
  if (base['priority'] !== current['priority']) {
    items.push(`Prioridad (${base['priority']} → ${current['priority']})`);
  }

  for (const { key, label, maxEach } of [
    { key: 'origin', label: 'Origen' },
    { key: 'phone', label: 'Teléfono' },
    { key: 'location', label: 'Dirección', maxEach: 28 },
  ] as { key: string; label: string; maxEach?: number }[]) {
    if (base[key] !== current[key]) {
      items.push(
        `${label} (${formatDelta(String(base[key] ?? ''), String(current[key] ?? ''), maxEach)})`,
      );
    }
  }

  if (base['lat'] !== current['lat'] || base['lng'] !== current['lng']) {
    items.push('Pin en el mapa');
  }

  for (const { key, label } of [
    { key: 'departmentId', label: 'Departamento' },
    { key: 'municipalityId', label: 'Municipio' },
  ]) {
    if (base[key] !== current[key]) items.push(label);
  }

  if (base['locationPhone'] !== current['locationPhone']) {
    items.push('Teléfono del enlace GPS');
  }

  for (const { key, label } of [
    { key: 'people', label: 'Personas involucradas' },
    { key: 'places', label: 'Lugares involucrados' },
    { key: 'vehicles', label: 'Vehículos involucrados' },
  ]) {
    if (JSON.stringify(base[key]) !== JSON.stringify(current[key])) {
      items.push(label);
    }
  }

  return items;
}

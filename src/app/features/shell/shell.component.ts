import { NgTemplateOutlet } from '@angular/common';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, OnDestroy, OnInit, Output, ViewChild, effect, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { emptyFieldsForType, getItemType, listItemTypes } from '../../core/items/item-registry';
import { AttachmentMeta, CustomField, Folder, Profile, VaultItem } from '../../core/models/vault.models';
import { AttachmentService } from '../../core/services/attachment.service';
import { VaultService } from '../../core/services/vault.service';
import { SyncService } from '../../core/sync/sync.service';
import { GoogleDriveLinkService } from '../../core/auth/google-drive-link.service';
import { LoggerService } from '../../core/services/logger.util';
import { defaultEncryptOnDriveForType } from '../../core/sync/drive-layout.util';
import { AccountSettingsComponent } from '../account-settings/account-settings.component';
import { ActivityHistoryComponent } from '../activity-history/activity-history.component';
import { GuidanceId } from '../../core/constants/page-guidance';
import { IconComponent } from '../../shared/icon/icon.component';
import { GuidancePanelComponent } from '../../shared/guidance-panel/guidance-panel.component';

const NONE_CATEGORY_ID = '__none__';
const DOCUMENTS_FILTER = '__documents__';
const SEARCH_MIN_LENGTH = 2;

type CategoryBar = { id: string; icon: string; label: string; count: number };
type CustomFolderBar = { id: string; name: string; count: number };
type ShellView = 'dash' | 'categories' | 'list' | 'detail';

const PROFILE_RELATIONSHIPS = [
  { value: 'self', label: 'Me' },
  { value: 'spouse', label: 'Spouse' },
  { value: 'child', label: 'Child' },
  { value: 'parent', label: 'Parent' },
  { value: 'sibling', label: 'Sibling' },
  { value: 'other', label: 'Other' },
];

@Component({
  selector: 'app-shell',
  standalone: true,
  imports: [FormsModule, NgTemplateOutlet, IconComponent, AccountSettingsComponent, ActivityHistoryComponent, GuidancePanelComponent],
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.css',
})
export class ShellComponent implements OnInit, OnDestroy {
  private readonly vault = inject(VaultService);
  private readonly attachments = inject(AttachmentService);
  readonly sync = inject(SyncService);
  private readonly googleLink = inject(GoogleDriveLinkService);
  private readonly log = inject(LoggerService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly sanitizer = inject(DomSanitizer);
  readonly profileRelationships = PROFILE_RELATIONSHIPS;

  @ViewChild('docInput') docInput?: ElementRef<HTMLInputElement>;

  @Output() locked = new EventEmitter<void>();

  profiles: Profile[] = [];
  customFolders: Folder[] = [];
  items: VaultItem[] = [];
  allForProfile: VaultItem[] = [];
  allVaultItems: VaultItem[] = [];
  allFolders: Folder[] = [];
  activeProfileId = '';
  selectedId: string | null = null;
  query = '';
  typeFilter = '';
  folderId = '';
  view: ShellView = 'dash';
  showEditor = false;
  showSearch = false;
  profileMenuOpen = false;
  showProfileModal = false;
  showCategoryModal = false;
  showSettingsModal = false;
  showHistoryModal = false;
  settingsFocusSection: 'password' | null = null;
  readonly types = listItemTypes();
  readonly defaultCategories = listItemTypes().filter((t) => t.id !== 'custom');

  get visibleDefaultCategories() {
    const hidden = this.hiddenBuiltinIds();
    return this.defaultCategories.filter((type) => !hidden.has(type.id));
  }
  categoryBars: CategoryBar[] = [];
  customFolderBars: CustomFolderBar[] = [];
  noneCategoryCount = 0;
  readonly noneCategoryId = NONE_CATEGORY_ID;
  readonly documentsFilter = DOCUMENTS_FILTER;

  showConfirmModal = false;
  confirmStep = 1;
  confirmTitle = '';
  confirmMessage = '';
  confirmSecondMessage = '';
  confirmDanger = false;
  confirmInfoOnly = false;
  private confirmAction: (() => void | Promise<void>) | null = null;

  draftType = 'password';
  draftTitle = '';
  draftFolderId = '';
  draftFields: Record<string, string> = {};
  draftCustom: CustomField[] = [];
  draftAttachments: AttachmentMeta[] = [];
  editingItemId: string | null = null;
  editorError = '';
  profileName = '';
  profileRelationship = 'spouse';
  profileError = '';
  profileEditingId: string | null = null;
  categoryName = '';
  categoryShared = false;
  categoryError = '';
  draftEncryptOnDrive = true;
  hiddenFields = new Set<string>();
  attachmentPreviewUrls: Record<string, string> = {};
  attachmentTextContent: Record<string, string> = {};
  attachmentPdfUrls: Record<string, string> = {};
  attachmentPdfFrames: Record<string, SafeResourceUrl> = {};
  attachmentFiles: Record<string, File> = {};
  attachmentOpenError = '';
  detailLoading = false;
  copyHint = '';
  syncBusy = false;

  private readonly watchSync = effect(() => {
    if (this.sync.catalogVersion() > 0) this.refresh();
  });

  get shellGuidanceId(): GuidanceId | null {
    if (this.showEditor || this.showSettingsModal) return null;
    if (this.view === 'dash') return 'shell-dash';
    if (this.view === 'categories') return 'shell-dash';
    if (this.view === 'list') return 'shell-list';
    if (this.view === 'detail') return 'shell-detail';
    return null;
  }

  get searchSuggestions(): VaultItem[] {
    const q = this.query.trim().toLowerCase();
    if (q.length < SEARCH_MIN_LENGTH || !this.showSearch) return [];
    return this.allVaultItems
      .filter((item) => item.title.toLowerCase().includes(q))
      .sort((a, b) => {
        const byProfile = this.getProfileName(a.profileId).localeCompare(this.getProfileName(b.profileId));
        if (byProfile !== 0) return byProfile;
        return a.title.localeCompare(b.title);
      })
      .slice(0, 10);
  }

  get searchQueryReady(): boolean {
    return this.query.trim().length >= SEARCH_MIN_LENGTH;
  }

  ngOnInit(): void {
    this.refresh();
    this.sync.startLiveSync();
    void this.resumeGoogleOAuth();
  }

  async syncFromScreen(): Promise<void> {
    if (this.syncBusy) return;
    this.syncBusy = true;
    try {
      await this.sync.syncNow();
      this.refresh();
    } finally {
      this.syncBusy = false;
    }
  }

  ngOnDestroy(): void {
    this.sync.stopLiveSync();
    this.watchSync.destroy();
    this.clearDetailPreviews();
  }

  private async resumeGoogleOAuth(): Promise<void> {
    const resume = await this.googleLink.resumePendingConnect();
    if (!resume) {
      return;
    }
    if (resume.openSettings) {
      this.showSettingsModal = true;
    }
  }

  refresh(): void {
    const activeProfileId = this.vault.getActiveProfileId();
    if (!activeProfileId) return;
    this.profiles = this.vault.listProfiles();
    this.activeProfileId = activeProfileId;
    this.customFolders = this.vault.listFolders();
    this.allVaultItems = this.vault.listAllItems();
    this.allFolders = this.vault.getVault()?.folders.slice() || [];
    this.allForProfile = this.vault.listItems();
    const q = this.query.trim().toLowerCase();
    this.items = this.allForProfile
      .filter((i) => {
        if (this.typeFilter === NONE_CATEGORY_ID) {
          if (!this.isUncategorized(i)) return false;
        } else if (this.typeFilter === DOCUMENTS_FILTER) {
          if (!(i.attachments?.length)) return false;
        } else if (this.typeFilter) {
          if (i.type !== this.typeFilter) return false;
          if (i.folderIds?.length) return false;
        }
        if (this.folderId && !i.folderIds?.includes(this.folderId)) return false;
        if (q.length >= SEARCH_MIN_LENGTH && !i.title.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    if (this.selectedId && !this.allForProfile.some((i) => i.id === this.selectedId)) {
      this.selectedId = null;
      this.view = this.typeFilter || this.folderId ? 'list' : 'dash';
    }

    if (this.folderId && !this.customFolders.some((f) => f.id === this.folderId)) {
      this.folderId = '';
      if (this.view === 'list') this.view = 'dash';
    }

    this.buildCharts();
  }

  get selected(): VaultItem | null {
    if (!this.selectedId) return null;
    return this.allForProfile.find((i) => i.id === this.selectedId) || null;
  }

  get activeProfile(): Profile | undefined {
    return this.profiles.find((p) => p.id === this.activeProfileId);
  }

  get totalCount(): number {
    return this.allForProfile.length;
  }

  get documentCount(): number {
    return this.allForProfile.reduce((n, i) => n + (i.attachments?.length || 0), 0);
  }

  typeIcon(id: string): string {
    return getItemType(id).icon || 'sparkles';
  }

  typeLabel(id: string): string {
    return getItemType(id).label;
  }

  fieldEntries(item: VaultItem) {
    return getItemType(item.type)
      .fields.map((f) => ({
        key: `f:${f.name}`,
        label: f.label,
        value: item.fields?.[f.name] || '',
        secret: f.type === 'password' || f.type === 'multiline-secret',
        multiline: f.type === 'textarea' || f.type === 'multiline-secret',
      }))
      .filter((x) => x.value);
  }

  customFieldEntries(item: VaultItem) {
    return (item.customFields || [])
      .map((c, index) => ({
        key: `c:${index}`,
        label: c.label || 'Custom field',
        value: c.value,
        secret: Boolean(c.secret),
        multiline: false,
      }))
      .filter((x) => x.label || x.value);
  }

  isFieldHidden(key: string): boolean {
    return this.hiddenFields.has(key);
  }

  toggleFieldHide(key: string): void {
    if (this.hiddenFields.has(key)) this.hiddenFields.delete(key);
    else this.hiddenFields.add(key);
  }

  async copyFieldValue(value: string): Promise<void> {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      this.copyHint = 'Copied';
    } catch {
      this.copyHint = 'Could not copy';
    }
    this.cdr.markForCheck();
    window.setTimeout(() => {
      this.copyHint = '';
      this.cdr.markForCheck();
    }, 1500);
  }

  driveLabel(item: VaultItem): string {
    return item.encryptOnDrive === false ? 'Plain on Drive' : 'Encrypted on Drive';
  }

  draftFieldDefs() {
    return getItemType(this.draftType).fields;
  }

  itemCategoryName(item: VaultItem): string {
    if (this.isUncategorized(item)) return 'None';
    const folderId = item.folderIds?.[0];
    if (folderId) {
      return this.customFolders.find((f) => f.id === folderId)?.name || 'None';
    }
    return this.typeLabel(item.type);
  }

  getProfileName(profileId: string): string {
    return this.profiles.find((p) => p.id === profileId)?.name || 'Profile';
  }

  itemCategoryNameFor(item: VaultItem, folders = this.allFolders): string {
    if (this.isUncategorizedItem(item, folders)) return 'None';
    const folderId = item.folderIds?.[0];
    if (folderId) {
      return folders.find((f) => f.id === folderId)?.name || 'None';
    }
    return this.typeLabel(item.type);
  }

  isUncategorized(item: VaultItem): boolean {
    return this.isUncategorizedItem(item, this.customFolders);
  }

  private isUncategorizedItem(item: VaultItem, folders: Folder[]): boolean {
    const profileFolders = folders.filter((f) => !f.profileId || f.profileId === item.profileId);
    const folderIds = item.folderIds || [];
    const hasValidFolder = folderIds.some((id) => profileFolders.some((f) => f.id === id));
    if (hasValidFolder) return false;
    if (folderIds.length > 0) return true;
    if (this.hiddenBuiltinIds().has(item.type)) return true;
    const defaultTypeIds = new Set(this.defaultCategories.map((t) => t.id));
    return !defaultTypeIds.has(item.type);
  }

  private hiddenBuiltinIds(): Set<string> {
    return new Set(this.vault.getVault()?.hiddenBuiltinCategoryIds || []);
  }

  private buildCharts(): void {
    this.categoryBars = this.visibleDefaultCategories.map((t) => ({
      id: t.id,
      icon: t.icon,
      label: t.label,
      count: this.allForProfile.filter((i) => i.type === t.id && !i.folderIds?.length).length,
    }));

    this.customFolderBars = this.customFolders
      .map((f) => ({
        id: f.id,
        name: f.name,
        count: this.allForProfile.filter((i) => i.folderIds?.includes(f.id)).length,
      }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    this.noneCategoryCount = this.allForProfile.filter((i) => this.isUncategorized(i)).length;
  }

  get pageTitle(): string {
    if (this.view === 'detail' && this.selected) return this.selected.title;
    if (this.view === 'list' && this.typeFilter === NONE_CATEGORY_ID) return 'None';
    if (this.view === 'list' && this.typeFilter === DOCUMENTS_FILTER) return 'Documents';
    if (this.view === 'categories') return 'Categories';
    if (this.view === 'list' && this.folderId) return this.activeFolderName;
    if (this.view === 'list' && this.typeFilter) return this.typeLabel(this.typeFilter);
    if (this.view === 'dash') return '';
    return this.activeProfile?.name || 'Dashboard';
  }

  get categoryCount(): number {
    return this.visibleDefaultCategories.length + this.customFolders.length + 1;
  }

  get activeFolderName(): string {
    return this.customFolders.find((f) => f.id === this.folderId)?.name || 'Category';
  }

  activeFolderNameForDraft(): string {
    return this.customFolders.find((f) => f.id === this.draftFolderId)?.name || 'Custom category';
  }

  isDefaultCategoryActive(typeId: string): boolean {
    return !this.draftFolderId && this.draftType === typeId;
  }

  isCustomCategoryActive(folderId: string): boolean {
    return this.draftFolderId === folderId;
  }

  selectDefaultCategory(typeId: string): void {
    this.draftFolderId = '';
    this.draftType = typeId;
    this.onTypeChange();
  }

  selectCustomCategory(folderId: string): void {
    this.draftFolderId = folderId;
  }

  async onProfileChange(id: string): Promise<void> {
    await this.vault.setActiveProfile(id);
    this.typeFilter = '';
    this.folderId = '';
    this.selectedId = null;
    this.view = 'dash';
    this.refresh();
  }

  toggleProfileMenu(event: Event): void {
    event.stopPropagation();
    this.profileMenuOpen = !this.profileMenuOpen;
  }

  async pickProfile(id: string): Promise<void> {
    this.profileMenuOpen = false;
    if (id !== this.activeProfileId) {
      await this.onProfileChange(id);
    }
  }

  @HostListener('document:click')
  closeProfileMenu(): void {
    this.profileMenuOpen = false;
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    this.profileMenuOpen = false;
  }

  toggleSearch(): void {
    this.profileMenuOpen = false;
    this.showSearch = !this.showSearch;
    if (!this.showSearch) {
      this.query = '';
      this.refresh();
    }
  }

  onSearchQueryChange(): void {
    this.refresh();
  }

  openSearchResult(itemId: string): void {
    const item = this.allVaultItems.find((i) => i.id === itemId);
    if (!item) return;
    void this.navigateToSearchItem(item);
  }

  private async navigateToSearchItem(item: VaultItem): Promise<void> {
    if (item.profileId !== this.activeProfileId) {
      await this.vault.setActiveProfile(item.profileId);
    }
    this.typeFilter = '';
    this.folderId = '';
    this.selectedId = item.id;
    this.view = 'detail';
    this.query = '';
    this.showSearch = false;
    this.refresh();
    void this.loadDetailPreviews();
  }

  onSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      if (!this.searchQueryReady) return;
      const first = this.searchSuggestions[0];
      if (first) {
        event.preventDefault();
        void this.navigateToSearchItem(first);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (this.query.trim()) {
        this.query = '';
        this.refresh();
      } else {
        this.toggleSearch();
      }
    }
  }

  back(): void {
    if (this.view === 'detail') {
      this.clearDetailPreviews();
      this.selectedId = null;
      this.view = this.typeFilter || this.folderId ? 'list' : 'dash';
      return;
    }
    if (this.view === 'list') {
      this.typeFilter = '';
      this.folderId = '';
      this.view = 'dash';
      this.clearDetailPreviews();
      this.refresh();
      return;
    }
    if (this.view === 'categories') {
      this.view = 'dash';
      this.refresh();
    }
  }

  openDash(): void {
    this.typeFilter = '';
    this.folderId = '';
    this.selectedId = null;
    this.view = 'dash';
    this.clearDetailPreviews();
    this.refresh();
  }

  openAllItems(): void {
    this.typeFilter = '';
    this.folderId = '';
    this.selectedId = null;
    this.view = 'list';
    this.clearDetailPreviews();
    this.refresh();
  }

  openCategoriesSection(): void {
    this.view = 'categories';
    this.typeFilter = '';
    this.folderId = '';
    this.selectedId = null;
    this.clearDetailPreviews();
    this.refresh();
  }

  openDocumentsView(): void {
    this.typeFilter = DOCUMENTS_FILTER;
    this.folderId = '';
    this.selectedId = null;
    this.view = 'list';
    this.clearDetailPreviews();
    this.refresh();
  }

  openNoneCategory(): void {
    this.typeFilter = NONE_CATEGORY_ID;
    this.folderId = '';
    this.selectedId = null;
    this.view = 'list';
    this.refresh();
  }

  openCategory(typeId: string): void {
    this.typeFilter = typeId;
    this.folderId = '';
    this.selectedId = null;
    this.view = 'list';
    this.refresh();
  }

  openCustomFolder(id: string): void {
    this.folderId = id;
    this.typeFilter = '';
    this.selectedId = null;
    this.view = 'list';
    this.refresh();
  }

  selectItem(id: string): void {
    this.clearDetailPreviews();
    this.selectedId = id;
    this.view = 'detail';
    this.hiddenFields.clear();
    void this.loadDetailPreviews();
  }

  private clearDetailPreviews(): void {
    for (const url of Object.values(this.attachmentPreviewUrls)) URL.revokeObjectURL(url);
    for (const url of Object.values(this.attachmentPdfUrls)) URL.revokeObjectURL(url);
    this.attachmentPreviewUrls = {};
    this.attachmentTextContent = {};
    this.attachmentPdfUrls = {};
    this.attachmentPdfFrames = {};
    this.attachmentFiles = {};
    this.attachmentOpenError = '';
    this.hiddenFields.clear();
  }

  private async loadDetailPreviews(): Promise<void> {
    const item = this.selected;
    if (!item?.attachments?.length) {
      this.detailLoading = false;
      return;
    }
    this.detailLoading = true;
    this.cdr.markForCheck();
    for (const att of item.attachments) {
      try {
        if (this.attachments.isText(att)) {
          const text = await this.attachments.loadText(att.id);
          this.attachmentTextContent = { ...this.attachmentTextContent, [att.id]: text };
          const blob = new Blob([text], { type: att.mimeType || 'text/plain' });
          const url = URL.createObjectURL(blob);
          this.attachmentPdfUrls = { ...this.attachmentPdfUrls, [att.id]: url };
          this.rememberFile(att, blob);
        } else {
          const mime = this.attachments.isPdf(att) ? 'application/pdf' : att.mimeType;
          const blob = await this.attachments.loadBlob(att.id, mime);
          const url = URL.createObjectURL(blob);
          this.rememberFile(att, blob);
          if (this.attachments.isImage(att)) {
            this.attachmentPreviewUrls = { ...this.attachmentPreviewUrls, [att.id]: url };
          } else if (this.attachments.isPdf(att)) {
            this.attachmentPdfUrls = { ...this.attachmentPdfUrls, [att.id]: url };
            this.attachmentPdfFrames = {
              ...this.attachmentPdfFrames,
              [att.id]: this.sanitizer.bypassSecurityTrustResourceUrl(url),
            };
          } else {
            this.attachmentPdfUrls = { ...this.attachmentPdfUrls, [att.id]: url };
          }
        }
      } catch {
        // Preview unavailable — attachment row still shows filename.
      }
    }
    this.detailLoading = false;
    this.cdr.markForCheck();
  }

  openAttachment(att: AttachmentMeta): void {
    this.attachmentOpenError = '';
    const url = this.attachmentPdfUrls[att.id] || this.attachmentPreviewUrls[att.id];
    const mobilePdf = window.matchMedia('(pointer: coarse)').matches && this.attachments.isPdf(att);
    if (url) {
      this.openPreparedUrl(url, att.fileName, mobilePdf);
      return;
    }
    void this.openAfterLoad(att);
  }

  shareAttachment(att: AttachmentMeta): void {
    this.attachmentOpenError = '';
    const file = this.attachmentFiles[att.id];
    if (!file) {
      this.attachmentOpenError = 'This document is still loading. Tap Share again in a moment.';
      return;
    }
    if (!navigator.canShare?.({ files: [file] })) {
      const url = this.attachmentPdfUrls[att.id] || this.attachmentPreviewUrls[att.id];
      if (url) this.openPreparedUrl(url, att.fileName, true);
      this.attachmentOpenError = 'This browser cannot open the share sheet. A copy was downloaded so you can attach it in mail or chat.';
      return;
    }
    void navigator.share({ files: [file], title: att.fileName }).catch((err: unknown) => {
      if (err instanceof Error && err.name === 'AbortError') return;
      this.attachmentOpenError = 'Sharing was blocked. Use Open, then send the file from there.';
      this.cdr.markForCheck();
    });
  }

  private rememberFile(att: AttachmentMeta, blob: Blob): void {
    const type = blob.type || att.mimeType || 'application/octet-stream';
    const file = new File([blob], att.fileName || 'file', { type });
    this.attachmentFiles = { ...this.attachmentFiles, [att.id]: file };
  }

  private async openAfterLoad(att: AttachmentMeta): Promise<void> {
    try {
      const mime = this.attachments.isPdf(att) ? 'application/pdf' : att.mimeType;
      const blob = await this.attachments.loadBlob(att.id, mime);
      const url = URL.createObjectURL(blob);
      this.rememberFile(att, blob);
      window.setTimeout(() => URL.revokeObjectURL(url), 120_000);
      const mobilePdf = window.matchMedia('(pointer: coarse)').matches && this.attachments.isPdf(att);
      this.openPreparedUrl(url, att.fileName, mobilePdf);
    } catch {
      this.attachmentOpenError = 'This document is not on this device yet. Stay online, then open the item again after sync.';
      this.cdr.markForCheck();
    }
  }

  private openPreparedUrl(url: string, fileName: string, download: boolean): void {
    const link = document.createElement('a');
    link.href = url;
    link.rel = 'noopener';
    if (download) link.download = fileName || 'document.pdf';
    else link.target = '_blank';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  openNew(): void {
    this.editingItemId = null;
    this.showEditor = true;
    const visibleIds = new Set(this.visibleDefaultCategories.map((type) => type.id));
    this.draftType =
      this.typeFilter && this.typeFilter !== NONE_CATEGORY_ID && visibleIds.has(this.typeFilter)
        ? this.typeFilter
        : this.visibleDefaultCategories[0]?.id || 'custom';
    this.draftTitle = '';
    this.draftFields = emptyFieldsForType(this.draftType);
    this.draftCustom = [];
    this.draftAttachments = [];
    this.draftFolderId = this.folderId || '';
    this.draftEncryptOnDrive = defaultEncryptOnDriveForType(this.draftType);
    this.editorError = '';
  }

  openEdit(): void {
    const item = this.selected;
    if (!item) return;
    this.openConfirm({
      title: 'Edit item?',
      message: `You are about to change saved details for "${item.title}" (passwords, account numbers, notes, etc.).`,
      secondMessage: 'Are you sure you want to continue? Your changes will overwrite what is stored.',
      action: () => this.beginEdit(item),
    });
  }

  private beginEdit(item: VaultItem): void {
    this.editingItemId = item.id;
    this.showEditor = true;
    this.draftType = item.type;
    this.draftTitle = item.title;
    this.draftFields = { ...emptyFieldsForType(item.type), ...(item.fields || {}) };
    this.draftCustom = (item.customFields || []).map((c) => ({ ...c }));
    this.draftAttachments = [...(item.attachments || [])];
    this.draftFolderId = item.folderIds?.[0] || '';
    this.draftEncryptOnDrive = item.encryptOnDrive !== false;
    this.editorError = '';
  }

  closeEditor(): void {
    this.showEditor = false;
    this.editingItemId = null;
    this.editorError = '';
  }

  openConfirm(opts: {
    title: string;
    message: string;
    secondMessage: string;
    danger?: boolean;
    infoOnly?: boolean;
    action?: () => void | Promise<void>;
  }): void {
    this.confirmTitle = opts.title;
    this.confirmMessage = opts.message;
    this.confirmSecondMessage = opts.secondMessage;
    this.confirmDanger = opts.danger ?? false;
    this.confirmInfoOnly = opts.infoOnly ?? false;
    this.confirmAction = opts.action || null;
    this.confirmStep = 1;
    this.showConfirmModal = true;
  }

  closeConfirm(): void {
    this.showConfirmModal = false;
    this.confirmStep = 1;
    this.confirmAction = null;
    this.confirmInfoOnly = false;
  }

  confirmNext(): void {
    if (this.confirmInfoOnly) {
      this.closeConfirm();
      return;
    }
    if (this.confirmStep === 1) {
      this.confirmStep = 2;
      return;
    }
    const action = this.confirmAction;
    this.closeConfirm();
    if (action) void action();
  }

  get confirmBody(): string {
    if (this.confirmInfoOnly || this.confirmStep === 1) return this.confirmMessage;
    return this.confirmSecondMessage;
  }

  get confirmPrimaryLabel(): string {
    if (this.confirmInfoOnly) return 'OK';
    if (this.confirmStep === 1) return 'Continue';
    return this.confirmDanger ? 'Yes, delete' : 'Yes, confirm';
  }

  deleteBuiltinCategory(typeId: string, event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();
    const label = this.typeLabel(typeId);
    this.openConfirm({
      title: 'Remove category?',
      message: `Remove category "${label}"? Items stay in your vault and will show under None.`,
      secondMessage: 'Are you absolutely sure? This category will be removed from the home screen.',
      danger: true,
      action: async () => {
        await this.vault.hideBuiltinCategory(typeId);
        if (this.typeFilter === typeId) {
          this.typeFilter = '';
          this.selectedId = null;
          this.view = 'dash';
        }
        this.refresh();
      },
    });
  }

  onTypeChange(): void {
    this.draftFields = emptyFieldsForType(this.draftType);
    if (!this.editingItemId) {
      this.draftEncryptOnDrive = defaultEncryptOnDriveForType(this.draftType);
    }
  }

  addCustomField(): void {
    this.draftCustom.push({ label: '', value: '', secret: false });
  }

  removeCustomField(i: number): void {
    const label = this.draftCustom[i]?.label?.trim() || 'this extra field';
    const index = i;
    this.openConfirm({
      title: 'Remove field?',
      message: `Remove the extra field "${label}" from this item?`,
      secondMessage: 'Are you sure? This cannot be undone after you save the item.',
      danger: true,
      action: () => {
        this.draftCustom.splice(index, 1);
      },
    });
  }

  get profileRelationshipsForAdd() {
    return PROFILE_RELATIONSHIPS.filter((r) => r.value !== 'self');
  }

  relationshipLabel(value: string): string {
    return PROFILE_RELATIONSHIPS.find((r) => r.value === value)?.label || value || 'Other';
  }

  /** "My vault" for self; otherwise "Mom's vault", etc. */
  profileVaultTitle(): string {
    const p = this.activeProfile;
    if (!p) return 'My vault';
    if (p.relationship === 'self' || p.name.trim().toLowerCase() === 'me') return 'My vault';
    return `${p.name}'s vault`;
  }

  openProfileModal(): void {
    this.profileError = '';
    this.startAddFamilyMember();
    this.showProfileModal = true;
  }

  closeProfileModal(): void {
    this.showProfileModal = false;
    this.profileError = '';
    this.profileEditingId = null;
  }

  startAddFamilyMember(): void {
    this.profileEditingId = null;
    this.profileName = '';
    this.profileRelationship = 'spouse';
    this.profileError = '';
  }

  startEditProfile(profile: Profile): void {
    this.profileEditingId = profile.id;
    this.profileName = profile.name;
    this.profileRelationship = profile.relationship || 'other';
    this.profileError = '';
  }

  async saveProfile(): Promise<void> {
    if (!this.profileName.trim()) {
      this.profileError = 'Name is required';
      return;
    }
    const creating = !this.profileEditingId;
    const profile = await this.vault.upsertProfile({
      id: this.profileEditingId || undefined,
      name: this.profileName.trim(),
      relationship: this.profileRelationship,
    });
    if (creating) {
      await this.vault.setActiveProfile(profile.id);
    }
    this.refresh();
    if (creating) {
      this.startAddFamilyMember();
      this.profileError = '';
    } else {
      this.closeProfileModal();
    }
  }

  async switchProfileInModal(id: string): Promise<void> {
    await this.onProfileChange(id);
    this.refresh();
  }

  async deleteProfile(id: string): Promise<void> {
    const profile = this.profiles.find((p) => p.id === id);
    if (!profile) return;
    this.openConfirm({
      title: 'Delete profile?',
      message: `Delete profile "${profile.name}" and all their items, categories, and documents? This cannot be undone.`,
      secondMessage: 'Are you absolutely sure? Everything for this profile will be permanently deleted.',
      danger: true,
      action: async () => {
        try {
          await this.vault.deleteProfile(id);
          this.refresh();
          if (this.profileEditingId === id) {
            this.startAddFamilyMember();
          }
        } catch {
          this.profileError = 'Could not delete this profile';
        }
      },
    });
  }

  pickDocument(): void {
    this.docInput?.nativeElement.click();
  }

  async onDocumentsSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = [...(input.files || [])];
    for (const file of files) {
      try {
        const meta = await this.attachments.save(file);
        this.draftAttachments.push(meta);
      } catch {
        this.editorError = 'Could not attach that file';
      }
    }
    input.value = '';
  }

  async removeDraftAttachment(id: string): Promise<void> {
    const file = this.draftAttachments.find((a) => a.id === id);
    const name = file?.fileName || 'this document';
    this.openConfirm({
      title: 'Remove document?',
      message: `Remove the document "${name}" from this item?`,
      secondMessage: 'Are you sure? The attachment will be removed when you save.',
      danger: true,
      action: async () => {
        this.draftAttachments = this.draftAttachments.filter((a) => a.id !== id);
        try {
          await this.attachments.remove(id);
        } catch {
          /* may already be gone */
        }
      },
    });
  }

  formatBytes(n: number): string {
    return this.attachments.formatBytes(n);
  }

  async saveItem(): Promise<void> {
    if (!this.draftTitle.trim()) {
      this.editorError = 'Title required';
      return;
    }
    const item = await this.vault.upsertItem({
      id: this.editingItemId || undefined,
      type: this.draftType,
      title: this.draftTitle.trim(),
      folderIds: this.draftFolderId ? [this.draftFolderId] : [],
      fields: { ...this.draftFields },
      customFields: this.draftCustom.filter((c) => c.label.trim() || c.value.trim()),
      attachments: [...this.draftAttachments],
      encryptOnDrive: this.draftEncryptOnDrive,
    });
    this.closeEditor();
    this.selectedId = item.id;
    this.view = 'detail';
    this.refresh();
    void this.loadDetailPreviews();
  }

  deleteSelected(): void {
    if (!this.selectedId) return;
    const id = this.selectedId;
    const title = this.selected?.title || 'this item';
    this.openConfirm({
      title: 'Delete item?',
      message: `Delete "${title}" permanently? This will remove the item and all saved details. Deleted items cannot be retrieved.`,
      secondMessage: 'Are you absolutely sure? This is your final confirmation — the item cannot be recovered.',
      danger: true,
      action: async () => {
        await this.vault.deleteItem(id);
        this.selectedId = null;
        this.view = this.typeFilter || this.folderId ? 'list' : 'dash';
        this.refresh();
      },
    });
  }

  openAddCategoryModal(): void {
    this.categoryName = '';
    this.categoryShared = false;
    this.categoryError = '';
    this.showCategoryModal = true;
  }

  closeCategoryModal(): void {
    this.showCategoryModal = false;
    this.categoryError = '';
  }

  async saveCategory(): Promise<void> {
    const name = this.categoryName.trim();
    if (!name) {
      this.categoryError = 'Please enter a category name.';
      return;
    }
    try {
      const folder = await this.vault.upsertFolder({ name, shared: this.categoryShared });
      this.closeCategoryModal();
      if (this.showEditor) {
        this.draftFolderId = folder.id;
      }
      this.refresh();
    } catch {
      this.categoryError = 'Could not create category. Try again.';
    }
  }

  deleteCustomCategory(categoryId: string, event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();
    const category = this.customFolders.find((f) => f.id === categoryId);
    if (!category) return;
    this.openConfirm({
      title: 'Remove category?',
      message: `Remove category "${category.name}"? Items stay in your vault but will move to None if they have no other category.`,
      secondMessage: 'Are you absolutely sure? This custom category will be permanently removed.',
      danger: true,
      action: async () => {
        await this.vault.deleteFolder(categoryId);
        if (this.folderId === categoryId) {
          this.folderId = '';
          this.selectedId = null;
          this.view = 'dash';
        }
        this.refresh();
      },
    });
  }

  async onAccountRemoved(): Promise<void> {
    this.showSettingsModal = false;
    await this.lock();
  }

  async lock(): Promise<void> {
    await this.vault.lockVault('manual');
    this.log.info('User locked vault from shell');
    this.locked.emit();
  }

  openSettingsModal(): void {
    this.settingsFocusSection = null;
    this.showSettingsModal = true;
  }

  openHistoryModal(): void {
    this.showHistoryModal = true;
  }

  closeHistoryModal(): void {
    this.showHistoryModal = false;
  }

  openRecoverySettings(): void {
    this.settingsFocusSection = 'password';
    this.showSettingsModal = true;
  }

  closeSettingsModal(): void {
    this.showSettingsModal = false;
    this.settingsFocusSection = null;
  }
}

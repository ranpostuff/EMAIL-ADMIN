/* ==========================================================================
   RESCUEPRIORITY — STUDENTS & SECTIONS MODULE
   --------------------------------------------------------------------------
   Additive module. Does NOT touch classrooms/, incidents/, or counters/.
   Reuses the existing Firebase connection, SCHOOL_FACILITIES list, and the
   isClassroomFacility() helper already exported from script.js instead of
   opening a second connection or duplicating the facility list.

   New Firebase paths owned by this file:
     students/{studentId}  -> lrn, firstName, middleName?, lastName,
                               extension?, parentMobileNo, parentEmail?,
                               sectionId, facilityId (denormalized)
     sections/{sectionId}  -> name, gradeId, gradeName, assignedTeacherId?,
                               facilityId  (must match a SCHOOL_FACILITIES id)

   Field names/shapes and the "QR encodes LRN only" approach are carried
   over from the astig frontend (features/student/types/student.ts +
   StudentQrModal.tsx) as a reference — no astig code or backend is used.

   QR generation uses the `qrcode` UMD build loaded via <script> in
   index.html (exposes window.QRCode), the same API astig's
   StudentQrModal.tsx calls: QRCode.toCanvas(canvas, text, options).
========================================================================== */

import { database, SCHOOL_FACILITIES, isClassroomFacility, displayFacilityName } from "./script.js";
import {
    ref,
    push,
    set,
    update,
    remove,
    onValue,
    get,
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-database.js";

const studentsRootRef = ref(database, "students");
const sectionsRootRef = ref(database, "sections");

/* studentLogins/{lrn} -> { studentId, passwordHash } — written only from
   here (the admin roster), one entry at a time by direct path (there's no
   need for a root-level ref/listener on the whole studentLogins/ tree).
   The Student Incident Reporter app reads a single studentLogins/{lrn}
   entry (by the LRN the student types in) at sign-in time to check the
   password; it never writes here itself. See this project's
   RULES-NOTES.md and the student app's README for the full login flow. */


/* Read-only ref + own live listener onto incidents/, same reasoning as
   insights.js: importing script.js's internal `incidents` binding proved
   unreliable for downstream modules (it didn't always reflect the latest
   snapshot by the time this file re-rendered). A dedicated listener here
   guarantees the Incidents column on the Section Roster view, the per-
   student Incidents tab, and the "Highest Incidents" sort all agree with
   Firebase's actual state. */
const incidentsRootRef = ref(database, "incidents");
let incidentsCache = [];

export let studentsState = {};   // studentId -> student record
export let sectionsState = {};   // sectionId -> section record

const classroomFacilities = SCHOOL_FACILITIES.filter(isClassroomFacility);

export function computeSectionStats(sectionId) {
    const section = sectionsState[sectionId];
    const facility = section ? SCHOOL_FACILITIES.find((f) => f.id === section.facilityId) : null;
    const roomName = facility ? facility.name : null;

    const sectionStudentIds = Object.entries(studentsState)
        .filter(([, s]) => s.sectionId === sectionId)
        .map(([id]) => id);
    const studentIdSet = new Set(sectionStudentIds);

    const incidentCount = incidentsCache.filter((inc) => {
        if (inc.studentId && studentIdSet.has(inc.studentId)) return true;
        if (roomName && inc.roomWide && inc.classroom === roomName) return true;
        return false;
    }).length;

    return { studentCount: sectionStudentIds.length, incidentCount };
}

/* ==========================================================================
   VALIDATION (mirrors astig's studentSchema.ts rules, re-implemented in
   plain JS since this project has no build step / no zod dependency)
========================================================================== */
function validateStudentForm(values) {
    const errors = {};

    if (!values.lrn || !values.lrn.trim()) errors.lrn = "LRN is required.";
    if (!values.firstName || !values.firstName.trim()) errors.firstName = "First name is required.";
    if (!values.lastName || !values.lastName.trim()) errors.lastName = "Last name is required.";
    if (!values.parentMobileNo || !values.parentMobileNo.trim()) errors.parentMobileNo = "Parent mobile number is required.";
    if (!values.sectionId) errors.sectionId = "Please select a section.";

    return errors;
}

function validateSectionForm(values) {
    const errors = {};

    if (!values.name || !values.name.trim()) errors.name = "Section name is required.";
    if (!values.gradeName || !values.gradeName.trim()) errors.gradeName = "Grade level is required.";
    if (!values.facilityId) errors.facilityId = "Please link a facility/room.";

    return errors;
}

function slugify(text) {
    return text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

/* ==========================================================================
   STUDENT PORTAL LOGIN (studentLogins/{lrn})
   --------------------------------------------------------------------------
   Same SHA-256-via-Web-Crypto hash used by the Student Incident Reporter
   app to compare a typed-in password (see that app's app.js) — duplicated
   here rather than shared, same convention as the duplicated firebaseConfig
   documented in both READMEs. This is a client-side hash, not a substitute
   for a real backend with salted/bcrypt-style hashing; see RULES-NOTES.md
   for that caveat.
========================================================================== */
async function hashPassword(rawPassword) {
    const bytes = new TextEncoder().encode(rawPassword);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* Keeps studentLogins/{lrn} in sync with a student's roster record:
     - if a new password was typed in, hash it and (over)write the login
       entry at the CURRENT lrn
     - if the LRN changed and no new password was given, the login entry
       (if any) moves from the old LRN key to the new one, carrying its
       existing password hash forward
     - otherwise, leaves any existing login entry untouched */
async function syncStudentLogin(studentId, lrn, rawPassword, previousLrn) {
    const lrnChanged = previousLrn && previousLrn !== lrn;
    let carriedHash = null;

    if (lrnChanged) {
        const oldSnapshot = await get(ref(database, `studentLogins/${previousLrn}`));
        if (oldSnapshot.exists()) carriedHash = oldSnapshot.val().passwordHash;
        await remove(ref(database, `studentLogins/${previousLrn}`));
    }

    if (rawPassword) {
        const passwordHash = await hashPassword(rawPassword);
        await set(ref(database, `studentLogins/${lrn}`), { studentId, passwordHash });
        return;
    }

    if (carriedHash) {
        await set(ref(database, `studentLogins/${lrn}`), { studentId, passwordHash: carriedHash });
        return;
    }

    // No new password, no LRN move to carry forward — just make sure an
    // existing entry at this LRN still points at the right studentId
    // (relevant only if a login was created before this student record
    // existed, which shouldn't normally happen, but costs nothing to check).
    const existingSnapshot = await get(ref(database, `studentLogins/${lrn}`));
    if (existingSnapshot.exists() && existingSnapshot.val().studentId !== studentId) {
        await update(ref(database, `studentLogins/${lrn}`), { studentId });
    }
}

/* ==========================================================================
   INITIALIZATION
========================================================================== */
document.addEventListener("DOMContentLoaded", () => {
    initStudentsModule();
});

export function initStudentsModule() {
    setupSubtabs();
    setupStudentsToolbar();
    setupSectionsToolbar();
    setupStudentModal();
    setupSectionModal();
    setupSectionsBrowser();
    setupSectionRosterView();
    setupStudentDetailModal();
    setupQrModal();

    onValue(sectionsRootRef, (snapshot) => {
        sectionsState = snapshot.val() || {};
        renderSectionsBrowser();
        renderSectionRoster();
        populateSectionDropdown();
    });

    onValue(studentsRootRef, (snapshot) => {
        studentsState = snapshot.val() || {};
        renderStudentsTable();
        renderSectionsBrowser();
        renderSectionRoster();
        if (studentDetailId) renderStudentDetailModal();
    });

    onValue(incidentsRootRef, (snapshot) => {
        const data = snapshot.val() || {};
        incidentsCache = Object.keys(data).map((key) => ({ key, ...data[key] }));
        renderSectionsBrowser();
        renderSectionRoster();
        if (studentDetailId) renderStudentDetailModal();
    });
}

/* ==========================================================================
   SUB-TABS (Students <-> Sections)
========================================================================== */
function setupSubtabs() {
    document.querySelectorAll(".students-subtab-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
            document.querySelectorAll(".students-subtab-btn").forEach((b) => b.classList.toggle("active", b === btn));

            const target = btn.dataset.subtab;
            document.querySelectorAll(".students-subpanel").forEach((panel) => {
                panel.classList.toggle("hidden", panel.dataset.subpanel !== target);
            });
        });
    });
}

/* ==========================================================================
   STUDENTS TABLE
========================================================================== */
let studentSearchTerm = "";

function setupStudentsToolbar() {
    const searchInput = document.getElementById("students-search-input");
    const addButton = document.getElementById("btn-add-student");

    if (searchInput) {
        searchInput.addEventListener("input", () => {
            studentSearchTerm = searchInput.value.trim().toLowerCase();
            renderStudentsTable();
        });
    }

    if (addButton) {
        addButton.addEventListener("click", () => openStudentModal(null));
    }
}

function studentFullName(student) {
    return [student.firstName, student.middleName, student.lastName, student.extension]
        .filter((v) => v && String(v).trim())
        .join(" ");
}

function studentInitials(student) {
    const first = (student.firstName || "").trim().charAt(0);
    const last = (student.lastName || "").trim().charAt(0);
    return (first + last).toUpperCase() || "?";
}

function renderStudentsTable() {
    const tbody = document.getElementById("students-table-body");
    const emptyState = document.getElementById("students-table-empty");

    if (!tbody) return;

    const rows = Object.entries(studentsState)
        .map(([id, student]) => ({ id, ...student }))
        .filter((student) => {
            if (!studentSearchTerm) return true;
            const haystack = `${studentFullName(student)} ${student.lrn}`.toLowerCase();
            return haystack.includes(studentSearchTerm);
        })
        ;

    rows.sort((a, b) => compareSectionRosterStudents(a, b));

    tbody.innerHTML = "";

    if (rows.length === 0) {
        if (emptyState) emptyState.classList.remove("hidden");
        return;
    }
    if (emptyState) emptyState.classList.add("hidden");

    rows.forEach((student) => {
        const section = sectionsState[student.sectionId];
        const tr = document.createElement("tr");

        const initials = studentInitials(student);
        const avatarHtml = student.photoUrl
            ? `<img src="${escapeHtml(student.photoUrl)}" alt="" class="student-row-avatar" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'student-row-avatar student-row-avatar-fallback',textContent:'${initials}'}))">`
            : `<span class="student-row-avatar student-row-avatar-fallback">${initials}</span>`;

        tr.innerHTML = `
            <td><div class="student-row-name">${avatarHtml}<span>${escapeHtml(studentFullName(student))}</span></div></td>
            <td><span class="pill-tag">${escapeHtml(student.lrn || "--")}</span></td>
            <td>${escapeHtml(section ? section.name : "Unassigned")}</td>
            <td>${escapeHtml(section ? section.gradeName : "--")}</td>
            <td>${escapeHtml(student.parentMobileNo || "--")}</td>
            <td>
                <div class="table-row-actions">
                    <button type="button" class="icon-btn btn-view-qr" data-id="${student.id}">QR</button>
                    <button type="button" class="icon-btn btn-edit-student" data-id="${student.id}">Edit</button>
                    <button type="button" class="icon-btn icon-btn-danger btn-delete-student" data-id="${student.id}">Delete</button>
                </div>
            </td>
        `;

        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".btn-view-qr").forEach((btn) => {
        btn.addEventListener("click", () => openQrModal(btn.dataset.id));
    });
    tbody.querySelectorAll(".btn-edit-student").forEach((btn) => {
        btn.addEventListener("click", () => openStudentModal(btn.dataset.id));
    });
    tbody.querySelectorAll(".btn-delete-student").forEach((btn) => {
        btn.addEventListener("click", () => deleteStudent(btn.dataset.id));
    });
}

async function deleteStudent(studentId) {
    const student = studentsState[studentId];
    if (!student) return;

    const confirmed = window.confirm(`Remove ${studentFullName(student)} (LRN ${student.lrn}) from the student list?`);
    if (!confirmed) return;

    await remove(ref(database, `students/${studentId}`));
    // Also drop their portal login, if any — an orphaned studentLogins entry
    // would otherwise still let someone log in as an LRN that no longer
    // resolves to a real student record.
    if (student.lrn) {
        remove(ref(database, `studentLogins/${student.lrn}`)).catch((error) => {
            console.error("Failed to remove student portal login:", error);
        });
    }
}

/* ==========================================================================
   STUDENT ADD / EDIT MODAL
========================================================================== */
let editingStudentId = null;

function setupStudentModal() {
    const modal = document.getElementById("student-modal");
    const closeBtn = document.getElementById("student-modal-close");
    const cancelBtn = document.getElementById("btn-student-cancel");
    const saveBtn = document.getElementById("btn-student-save");

    if (closeBtn) closeBtn.addEventListener("click", closeStudentModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeStudentModal);
    if (modal) {
        modal.addEventListener("click", (event) => {
            if (event.target === modal) closeStudentModal();
        });
    }
    if (saveBtn) saveBtn.addEventListener("click", handleStudentSave);
}

function populateSectionDropdown() {
    const select = document.getElementById("student-field-sectionId");
    if (!select) return;

    const currentValue = select.value;
    select.innerHTML = '<option value="">Select a section...</option>';

    Object.entries(sectionsState)
        .sort((a, b) => (a[1].name || "").localeCompare(b[1].name || ""))
        .forEach(([id, section]) => {
            const opt = document.createElement("option");
            opt.value = id;
            opt.textContent = `${section.name} (${section.gradeName})`;
            select.appendChild(opt);
        });

    if (currentValue) select.value = currentValue;
}

let editingStudentPreviousLrn = null; // LRN this student had when the modal opened (to detect a change)

function openStudentModal(studentId) {
    editingStudentId = studentId;
    const modal = document.getElementById("student-modal");
    const title = document.getElementById("student-modal-title");
    const student = studentId ? studentsState[studentId] : null;
    editingStudentPreviousLrn = student?.lrn || null;

    clearStudentFormErrors();

    document.getElementById("student-field-lrn").value = student?.lrn || "";
    document.getElementById("student-field-firstName").value = student?.firstName || "";
    document.getElementById("student-field-middleName").value = student?.middleName || "";
    document.getElementById("student-field-lastName").value = student?.lastName || "";
    document.getElementById("student-field-extension").value = student?.extension || "";
    document.getElementById("student-field-parentMobileNo").value = student?.parentMobileNo || "";
    document.getElementById("student-field-parentEmail").value = student?.parentEmail || "";
    document.getElementById("student-field-sectionId").value = student?.sectionId || "";
    document.getElementById("student-field-photoUrl").value = student?.photoUrl || "";
    document.getElementById("student-field-password").value = "";

    const statusEl = document.getElementById("student-field-password-status");
    if (statusEl) statusEl.textContent = "";
    if (statusEl && student?.lrn) {
        get(ref(database, `studentLogins/${student.lrn}`))
            .then((snapshot) => {
                statusEl.textContent = snapshot.exists() ? "(login is set)" : "(no login set yet)";
            })
            .catch(() => { /* status label is a nicety, not worth surfacing an error over */ });
    }

    if (title) title.textContent = student ? "Edit Student" : "Add Student";
    if (modal) modal.classList.remove("hidden");
}

function closeStudentModal() {
    const modal = document.getElementById("student-modal");
    if (modal) modal.classList.add("hidden");
    editingStudentId = null;
}

function clearStudentFormErrors() {
    document.querySelectorAll("#student-modal .field-error").forEach((el) => (el.textContent = ""));
    const generalError = document.getElementById("student-form-general-error");
    if (generalError) generalError.classList.add("hidden");
}

async function handleStudentSave() {
    const values = {
        lrn: document.getElementById("student-field-lrn").value.trim(),
        firstName: document.getElementById("student-field-firstName").value.trim(),
        middleName: document.getElementById("student-field-middleName").value.trim(),
        lastName: document.getElementById("student-field-lastName").value.trim(),
        extension: document.getElementById("student-field-extension").value.trim(),
        parentMobileNo: document.getElementById("student-field-parentMobileNo").value.trim(),
        parentEmail: document.getElementById("student-field-parentEmail").value.trim(),
        sectionId: document.getElementById("student-field-sectionId").value,
        photoUrl: document.getElementById("student-field-photoUrl").value.trim(),
        password: document.getElementById("student-field-password").value
    };

    clearStudentFormErrors();
    const errors = validateStudentForm(values);

    if (Object.keys(errors).length > 0) {
        Object.entries(errors).forEach(([field, message]) => {
            const el = document.getElementById(`student-error-${field}`);
            if (el) el.textContent = message;
        });
        return;
    }

    // Duplicate-LRN guard (LRN is the QR payload and the scan-time lookup
    // key, so it must be unique across students).
    const duplicate = Object.entries(studentsState).find(
        ([id, s]) => s.lrn === values.lrn && id !== editingStudentId
    );
    if (duplicate) {
        const generalError = document.getElementById("student-form-general-error");
        if (generalError) {
            generalError.textContent = "That LRN is already registered to another student.";
            generalError.classList.remove("hidden");
        }
        return;
    }

    const section = sectionsState[values.sectionId];
    const payload = {
        lrn: values.lrn,
        firstName: values.firstName,
        middleName: values.middleName || null,
        lastName: values.lastName,
        extension: values.extension || null,
        parentMobileNo: values.parentMobileNo,
        parentEmail: values.parentEmail || null,
        sectionId: values.sectionId,
        facilityId: section ? section.facilityId : null,  // denormalized for fast scan-time lookup
        photoUrl: values.photoUrl || null                 
    };

    let studentId = editingStudentId;
    if (editingStudentId) {
        await update(ref(database, `students/${editingStudentId}`), payload);
    } else {
        const newRef = push(studentsRootRef);
        await set(newRef, payload);
        studentId = newRef.key;
    }

    try {
        await syncStudentLogin(studentId, values.lrn, values.password, editingStudentPreviousLrn);
    } catch (error) {
        console.error("Failed to save student portal login:", error);
        const generalError = document.getElementById("student-form-general-error");
        if (generalError) {
            generalError.textContent = "Student saved, but the portal password couldn't be updated. Try again from Edit Student.";
            generalError.classList.remove("hidden");
        }
        return;
    }

    closeStudentModal();
}

let sectionsBrowseLevel = "grades"; // "grades" | "sections"
let currentGradeId = null;
let sectionsSortMode = "alpha"; // "alpha" | "incidents"

function setupSectionsToolbar() {
    const addButton = document.getElementById("btn-add-section");
    if (addButton) addButton.addEventListener("click", () => openSectionModal(null));
}

function setupSectionsBrowser() {
    const sortSelect = document.getElementById("sections-sort-select");
    if (sortSelect) {
        sortSelect.addEventListener("change", () => {
            sectionsSortMode = sortSelect.value;
            renderSectionsBrowser();
        });
    }

    const backButton = document.getElementById("btn-back-to-grades");
    if (backButton) {
        backButton.addEventListener("click", () => {
            sectionsBrowseLevel = "grades";
            currentGradeId = null;
            renderSectionsBrowser();
        });
    }
}

// Groups sections by gradeId (falls back to a slug of gradeName for any
// legacy record saved before gradeId existed), sorted numerically-aware so
// "Grade 2" sorts before "Grade 10".
function getGradeGroups() {
    const groups = new Map();

    Object.entries(sectionsState).forEach(([id, section]) => {
        const gradeId = section.gradeId || slugify(section.gradeName || "ungraded");
        if (!groups.has(gradeId)) {
            groups.set(gradeId, { gradeId, gradeName: section.gradeName || "Ungraded", sectionIds: [] });
        }
        groups.get(gradeId).sectionIds.push(id);
    });

    return [...groups.values()].sort((a, b) =>
        a.gradeName.localeCompare(b.gradeName, undefined, { numeric: true })
    );
}

function renderSectionsBrowser() {
    const gradesView = document.getElementById("grade-folders-view");
    const sectionsView = document.getElementById("sections-in-grade-view");
    if (!gradesView || !sectionsView) return;

    if (sectionsBrowseLevel === "sections" && currentGradeId && getGradeGroups().some((g) => g.gradeId === currentGradeId)) {
        gradesView.classList.add("hidden");
        sectionsView.classList.remove("hidden");
        renderSectionsInGrade();
    } else {
        sectionsBrowseLevel = "grades";
        currentGradeId = null;
        gradesView.classList.remove("hidden");
        sectionsView.classList.add("hidden");
        renderGradeFolders();
    }
}

function renderGradeFolders() {
    const grid = document.getElementById("grade-folders-grid");
    const emptyState = document.getElementById("grade-folders-empty");
    if (!grid) return;

    const groups = getGradeGroups();
    grid.innerHTML = "";

    if (groups.length === 0) {
        if (emptyState) emptyState.classList.remove("hidden");
        return;
    }
    if (emptyState) emptyState.classList.add("hidden");

    groups.forEach((group) => {
        let incidentTotal = 0;
        let studentTotal = 0;

        group.sectionIds.forEach((id) => {
            const stats = computeSectionStats(id);
            incidentTotal += stats.incidentCount;
            studentTotal += stats.studentCount;
        });

        const card = document.createElement("button");
        card.type = "button";
        card.className = "grade-folder-card";
        card.dataset.gradeId = group.gradeId;
        card.innerHTML = `
            <span class="grade-folder-icon" aria-hidden="true">${folderIconSvg('grade')}</span>
            <span class="grade-folder-name">${escapeHtml(group.gradeName)}</span>
            <span class="grade-folder-meta">${group.sectionIds.length} section${group.sectionIds.length === 1 ? "" : "s"} &middot; ${studentTotal} student${studentTotal === 1 ? "" : "s"}</span>
            <span class="grade-folder-stats">
                <span class="grade-folder-stat stat-incidents">${incidentTotal} incident${incidentTotal === 1 ? "" : "s"}</span>
            </span>
        `;
        card.addEventListener("click", () => {
            currentGradeId = group.gradeId;
            sectionsBrowseLevel = "sections";
            renderSectionsBrowser();
        });
        grid.appendChild(card);
    });
}

function renderSectionsInGrade() {
    const list = document.getElementById("sections-in-grade-list");
    const emptyState = document.getElementById("sections-in-grade-empty");
    const titleEl = document.getElementById("sections-in-grade-title");
    if (!list) return;

    const group = getGradeGroups().find((g) => g.gradeId === currentGradeId);
    if (!group) {
        sectionsBrowseLevel = "grades";
        currentGradeId = null;
        renderSectionsBrowser();
        return;
    }

    if (titleEl) titleEl.textContent = group.gradeName;

    const sortSelect = document.getElementById("sections-sort-select");
    if (sortSelect && sortSelect.value !== sectionsSortMode) sortSelect.value = sectionsSortMode;

    const rows = group.sectionIds.map((id) => ({
        id,
        section: sectionsState[id],
        stats: computeSectionStats(id)
    }));

    if (sectionsSortMode === "incidents") {
        rows.sort((a, b) => b.stats.incidentCount - a.stats.incidentCount || a.section.name.localeCompare(b.section.name));
    } else {
        rows.sort((a, b) => (a.section.name || "").localeCompare(b.section.name || ""));
    }

    list.innerHTML = "";

    if (rows.length === 0) {
        if (emptyState) emptyState.classList.remove("hidden");
        return;
    }
    if (emptyState) emptyState.classList.add("hidden");

    rows.forEach(({ id, section, stats }) => {
        const facility = SCHOOL_FACILITIES.find((f) => f.id === section.facilityId);

        const card = document.createElement("div");
        card.className = "section-folder-card";
        card.innerHTML = `
            <button type="button" class="section-folder-open" data-id="${id}">
                <span class="section-folder-icon" aria-hidden="true">${folderIconSvg('section')}</span>
                <span class="section-folder-body">
                    <span class="section-folder-name">${escapeHtml(section.name)}</span>
                    <span class="section-folder-meta">${escapeHtml(section.assignedTeacherId || "Unassigned adviser")} &middot; ${escapeHtml(facility ? displayFacilityName(facility.name) : "Not linked")}</span>
                </span>
                <span class="section-folder-stats">
                    <span class="section-folder-stat">${stats.studentCount} student${stats.studentCount === 1 ? "" : "s"}</span>
                    <span class="section-folder-stat stat-incidents">${stats.incidentCount} incident${stats.incidentCount === 1 ? "" : "s"}</span>
                </span>
            </button>
            <div class="table-row-actions section-folder-actions">
                <button type="button" class="icon-btn btn-edit-section" data-id="${id}">Edit</button>
                <button type="button" class="icon-btn icon-btn-danger btn-delete-section" data-id="${id}">Delete</button>
            </div>
        `;
        list.appendChild(card);
    });

    list.querySelectorAll(".section-folder-open").forEach((btn) => {
        btn.addEventListener("click", () => openSectionRosterView(btn.dataset.id));
    });
    list.querySelectorAll(".btn-edit-section").forEach((btn) => {
        btn.addEventListener("click", () => openSectionModal(btn.dataset.id));
    });
    list.querySelectorAll(".btn-delete-section").forEach((btn) => {
        btn.addEventListener("click", () => deleteSection(btn.dataset.id));
    });
}

async function deleteSection(sectionId) {
    const section = sectionsState[sectionId];
    if (!section) return;

    const studentCount = Object.values(studentsState).filter((s) => s.sectionId === sectionId).length;
    if (studentCount > 0) {
        window.alert(`Can't delete "${section.name}" — ${studentCount} student(s) are still assigned to it. Reassign them first.`);
        return;
    }

    const confirmed = window.confirm(`Delete section "${section.name}"?`);
    if (!confirmed) return;

    await remove(ref(database, `sections/${sectionId}`));
}

/* ==========================================================================
   SECTION ADD / EDIT MODAL
========================================================================== */
let editingSectionId = null;

function setupSectionModal() {
    const modal = document.getElementById("section-modal");
    const closeBtn = document.getElementById("section-modal-close");
    const cancelBtn = document.getElementById("btn-section-cancel");
    const saveBtn = document.getElementById("btn-section-save");

    if (closeBtn) closeBtn.addEventListener("click", closeSectionModal);
    if (cancelBtn) cancelBtn.addEventListener("click", closeSectionModal);
    if (modal) {
        modal.addEventListener("click", (event) => {
            if (event.target === modal) closeSectionModal();
        });
    }
    if (saveBtn) saveBtn.addEventListener("click", handleSectionSave);

    populateFacilityDropdown();
}

function populateFacilityDropdown() {
    const select = document.getElementById("section-field-facilityId");
    if (!select) return;

    select.innerHTML = '<option value="">Select a room on the campus map...</option>';

    classroomFacilities.forEach((facility) => {
        const opt = document.createElement("option");
        opt.value = facility.id;
        opt.textContent = `${displayFacilityName(facility.name)} — ${facility.section} (${facility.zone})`;
        select.appendChild(opt);
    });
}

function openSectionModal(sectionId) {
    editingSectionId = sectionId;
    const modal = document.getElementById("section-modal");
    const title = document.getElementById("section-modal-title");
    const section = sectionId ? sectionsState[sectionId] : null;

    clearSectionFormErrors();

    document.getElementById("section-field-name").value = section?.name || "";
    document.getElementById("section-field-gradeName").value = section?.gradeName || "";
    document.getElementById("section-field-assignedTeacherId").value = section?.assignedTeacherId || "";
    document.getElementById("section-field-facilityId").value = section?.facilityId || "";

    if (title) title.textContent = section ? "Edit Section" : "Add Section";
    if (modal) modal.classList.remove("hidden");
}

function closeSectionModal() {
    const modal = document.getElementById("section-modal");
    if (modal) modal.classList.add("hidden");
    editingSectionId = null;
}

function clearSectionFormErrors() {
    document.querySelectorAll("#section-modal .field-error").forEach((el) => (el.textContent = ""));
}

async function handleSectionSave() {
    const values = {
        name: document.getElementById("section-field-name").value.trim(),
        gradeName: document.getElementById("section-field-gradeName").value.trim(),
        assignedTeacherId: document.getElementById("section-field-assignedTeacherId").value.trim(),
        facilityId: document.getElementById("section-field-facilityId").value
    };

    clearSectionFormErrors();
    const errors = validateSectionForm(values);

    if (Object.keys(errors).length > 0) {
        Object.entries(errors).forEach(([field, message]) => {
            const el = document.getElementById(`section-error-${field}`);
            if (el) el.textContent = message;
        });
        return;
    }

    const payload = {
        name: values.name,
        gradeName: values.gradeName,
        gradeId: slugify(values.gradeName),
        assignedTeacherId: values.assignedTeacherId || null,
        facilityId: values.facilityId
    };

    if (editingSectionId) {
        await update(ref(database, `sections/${editingSectionId}`), payload);

        // Keep denormalized facilityId in sync on every student in this
        // section, so scan-time lookups never point at a stale room.
        const affected = Object.entries(studentsState).filter(([, s]) => s.sectionId === editingSectionId);
        await Promise.all(
            affected.map(([id]) => update(ref(database, `students/${id}`), { facilityId: values.facilityId }))
        );
    } else {
        await set(push(sectionsRootRef), payload);
    }

    closeSectionModal();
}

let rosterSectionId = null;
let rosterSearchTerm = "";
let rosterSortMode = "alpha-asc";

let studentDetailId = null;
let studentDetailTab = "overview";
let studentDetailSelection = null;

function setupSectionRosterView() {
    const backButton = document.getElementById("btn-back-to-sections");
    if (backButton) backButton.addEventListener("click", closeSectionRosterView);

    const searchInput = document.getElementById("section-roster-search-input");
    if (searchInput) {
        searchInput.addEventListener("input", () => {
            rosterSearchTerm = searchInput.value.trim().toLowerCase();
            renderSectionRoster();
        });
    }

    const sortSelect = document.getElementById("section-roster-sort-select");
    if (sortSelect) {
        sortSelect.addEventListener("change", () => {
            rosterSortMode = sortSelect.value || "alpha-asc";
            renderSectionRoster();
        });
    }
}

function openSectionRosterView(sectionId) {
    const section = sectionsState[sectionId];
    if (!section) return;

    rosterSectionId = sectionId;
    rosterSearchTerm = "";
    rosterSortMode = "alpha-asc";
    const searchInput = document.getElementById("section-roster-search-input");
    if (searchInput) searchInput.value = "";
    const sortSelect = document.getElementById("section-roster-sort-select");
    if (sortSelect) sortSelect.value = rosterSortMode;

    const view = document.getElementById("section-roster-view");
    const title = document.getElementById("section-roster-title");
    const subtitle = document.getElementById("section-roster-subtitle");
    const facility = SCHOOL_FACILITIES.find((f) => f.id === section.facilityId);

    if (title) title.textContent = section.name;
    if (subtitle) {
        subtitle.textContent = `${section.gradeName || "--"} \u00b7 ${facility ? displayFacilityName(facility.name) : "Not linked"} \u00b7 ${section.assignedTeacherId || "Unassigned adviser"}`;
    }

    renderSectionRoster();
    if (view) view.classList.remove("hidden");
    document.body.classList.add("rp-fullscreen-open"); // locks page scroll behind the full-screen view

}

function closeSectionRosterView() {
    const view = document.getElementById("section-roster-view");
    if (view) view.classList.add("hidden");
    document.body.classList.remove("rp-fullscreen-open");

    rosterSectionId = null;
    closeStudentDetailModal();
}

function compareSectionRosterStudents(a, b) {
    const nameA = studentFullName(a).toLowerCase();
    const nameB = studentFullName(b).toLowerCase();
    const incidentsA = incidentsCache.filter((i) => i.studentId === a.id).length;
    const incidentsB = incidentsCache.filter((i) => i.studentId === b.id).length;

    if (rosterSortMode === "alpha-desc") return nameB.localeCompare(nameA);
    if (rosterSortMode === "incidents-desc") return (incidentsB - incidentsA) || nameA.localeCompare(nameB);
    return nameA.localeCompare(nameB);
}

function renderSectionRoster() {
    const tbody = document.getElementById("section-roster-table-body");
    const emptyState = document.getElementById("section-roster-empty");
    const countEl = document.getElementById("section-roster-count");
    if (!tbody || !rosterSectionId) return;

    const rows = Object.entries(studentsState)
        .filter(([, student]) => student.sectionId === rosterSectionId)
        .map(([id, student]) => ({ id, ...student }))
        .filter((student) => {
            if (!rosterSearchTerm) return true;
            const haystack = `${studentFullName(student)} ${student.lrn}`.toLowerCase();
            return haystack.includes(rosterSearchTerm);
        })
        .sort((a, b) => studentFullName(a).localeCompare(studentFullName(b)));

    if (countEl) countEl.textContent = `${rows.length} student${rows.length === 1 ? "" : "s"}`;

    tbody.innerHTML = "";

    if (rows.length === 0) {
        if (emptyState) emptyState.classList.remove("hidden");
        return;
    }
    if (emptyState) emptyState.classList.add("hidden");

    rows.forEach((student) => {
        const studentIncidentCount = incidentsCache.filter((i) => i.studentId === student.id).length;

        const initials = studentInitials(student);
        const avatarHtml = student.photoUrl
            ? `<img src="${escapeHtml(student.photoUrl)}" alt="" class="student-row-avatar" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'student-row-avatar student-row-avatar-fallback',textContent:'${initials}'}))">`
            : `<span class="student-row-avatar student-row-avatar-fallback">${initials}</span>`;

        const tr = document.createElement("tr");
        tr.innerHTML = `
            <td><div class="student-row-name">${avatarHtml}<span>${escapeHtml(studentFullName(student))}</span></div></td>
            <td><span class="pill-tag">${escapeHtml(student.lrn || "--")}</span></td>
            <td>${studentIncidentCount}</td>
            <td>
                <div class="table-row-actions">
                    <button type="button" class="icon-btn btn-primary-action btn-view-student-detail" data-id="${student.id}">View</button>
                    <button type="button" class="icon-btn btn-view-qr" data-id="${student.id}">QR</button>
                    <button type="button" class="icon-btn btn-edit-student" data-id="${student.id}">Edit</button>
                    <button type="button" class="icon-btn icon-btn-danger btn-delete-student" data-id="${student.id}">Delete</button>
                </div>
            </td>
        `;
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll(".btn-view-student-detail").forEach((btn) => {
        btn.addEventListener("click", () => openStudentDetailModal(btn.dataset.id));
    });
    tbody.querySelectorAll(".btn-view-qr").forEach((btn) => {
        btn.addEventListener("click", () => openQrModal(btn.dataset.id));
    });
    tbody.querySelectorAll(".btn-edit-student").forEach((btn) => {
        btn.addEventListener("click", () => openStudentModal(btn.dataset.id));
    });
    tbody.querySelectorAll(".btn-delete-student").forEach((btn) => {
        btn.addEventListener("click", () => deleteStudent(btn.dataset.id));
    });
}

function setupStudentDetailModal() {
    const closeBtn = document.getElementById("student-detail-modal-close");
    if (closeBtn) closeBtn.addEventListener("click", closeStudentDetailModal);
}

function openStudentDetailModal(studentId) {
    const student = studentsState[studentId];
    if (!student) return;

    studentDetailId = studentId;
    studentDetailTab = "overview";
    studentDetailSelection = null;

    const modal = document.getElementById("student-detail-modal");
    if (modal) {
        modal.classList.remove("hidden");
        modal.setAttribute("aria-hidden", "false");
    }
    document.body.classList.add("student-detail-open");

    renderStudentDetailModal();
}

function closeStudentDetailModal() {
    const modal = document.getElementById("student-detail-modal");
    if (modal) {
        modal.classList.add("hidden");
        modal.setAttribute("aria-hidden", "true");
    }
    document.body.classList.remove("student-detail-open");
    studentDetailId = null;
    studentDetailTab = "overview";
    studentDetailSelection = null;
}

function renderStudentDetailModal() {
    if (!studentDetailId) return;
    const student = studentsState[studentDetailId];
    if (!student) {
        closeStudentDetailModal();
        return;
    }

    const titleEl = document.getElementById("student-detail-title");
    const subtitleEl = document.getElementById("student-detail-subtitle");
    const section = sectionsState[student.sectionId];

    if (titleEl) titleEl.textContent = studentFullName(student);
    if (subtitleEl) {
        subtitleEl.textContent = section ? `${section.gradeName || "--"} \u00b7 ${section.name}` : "No section on file";
    }

    const avatarEl = document.getElementById("student-detail-avatar");
    const lrnChipEl = document.getElementById("student-detail-lrn-chip");
    const initials = studentFullName(student)
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() || "")
        .join("") || "ST";
    if (avatarEl) avatarEl.textContent = initials;
    if (lrnChipEl) lrnChipEl.textContent = `LRN: ${student.lrn || "--"}`;

    const studentIncidents = incidentsCache
        .filter((i) => i.studentId === studentDetailId)
        .slice()
        .sort((a, b) => b.timestamp - a.timestamp);

    syncStudentDetailSelection(studentDetailTab, studentIncidents);

    const tabsEl = document.getElementById("student-detail-tabs");
    const panelEl = document.getElementById("student-detail-tab-panel");

    if (tabsEl) {
        tabsEl.innerHTML = `
            ${renderTabButton("overview", "Overview", null, studentDetailTab)}
            ${renderTabButton("incidents", "Incidents", studentIncidents.length, studentDetailTab)}
        `;
        tabsEl.querySelectorAll(".section-detail-tab").forEach((tabBtn) => {
            tabBtn.addEventListener("click", () => {
                studentDetailTab = tabBtn.dataset.tab;
                studentDetailSelection = null;
                renderStudentDetailModal();
            });
        });
    }

    if (panelEl) {
        panelEl.innerHTML = renderTabPanelContent(studentDetailTab, { student, studentIncidents });
        panelEl.querySelectorAll("[data-record-kind][data-record-key]").forEach((btn) => {
            btn.addEventListener("click", () => {
                studentDetailSelection = {
                    tab: studentDetailTab,
                    kind: btn.dataset.recordKind,
                    key: btn.dataset.recordKey
                };
                renderStudentDetailModal();
            });
        });
    }
}

function renderTabButton(tabId, label, count, activeTab) {
    const hasCount = typeof count === "number";
    return `
        <button type="button" class="section-detail-tab ${activeTab === tabId ? "active" : ""}" data-tab="${tabId}">
            ${label}${hasCount ? ` <span class="tab-count">${count}</span>` : ""}
        </button>
    `;
}

function renderTabPanelContent(activeTab, data) {
    const { student, studentIncidents } = data;

    if (activeTab === "incidents") {
        return renderStudentRecordCollection({
            kind: "incident",
            title: "Incident Records",
            helper: studentIncidents.length ? "Select an incident to see reporter, location, status, and the submitted description." : "No incidents on record for this student.",
            records: studentIncidents,
            listHtml: studentIncidents.length
                ? studentIncidents.map((incident) => renderIncidentListButton(incident, isStudentDetailRecordSelected("incident", incident.key))).join("")
                : '<p class="section-detail-history-empty">No incidents on record for this student.</p>',
            detailHtml: renderIncidentDetailCard(studentIncidents.find((incident) => isStudentDetailRecordSelected("incident", incident.key)) || null)
        });
    }

    return `
        <div class="student-detail-overview-grid">
            <section class="student-detail-info-card">
                <div class="student-detail-info-card-heading">Student Information</div>
                <dl class="student-detail-info-list">
                    <div><dt>LRN</dt><dd>${escapeHtml(student.lrn || "--")}</dd></div>
                    <div><dt>Grade &amp; Section</dt><dd>${escapeHtml(formatStudentSectionLabel(student))}</dd></div>
                    <div><dt>Parent Mobile</dt><dd>${escapeHtml(student.parentMobileNo || "--")}</dd></div>
                    <div><dt>Parent Email</dt><dd>${escapeHtml(student.parentEmail || "--")}</dd></div>
                </dl>
            </section>
            <section class="student-detail-info-card">
                <div class="student-detail-info-card-heading">Incident summary</div>
                <div class="student-detail-stat-grid">
                    <div class="student-detail-stat"><span>Incidents</span><strong>${studentIncidents.length}</strong><small>${studentIncidents.length === 1 ? "record" : "records"}</small></div>
                </div>
            </section>
        </div>
    `;
}

function renderStudentRecordCollection({ kind, title, helper, records, listHtml, detailHtml }) {
    const count = records.length;
    return `
        <div class="student-detail-record-layout">
            <section class="student-detail-record-list-panel">
                <div class="student-detail-section-heading">
                    <div>
                        <h3>${title}</h3>
                        <p>${helper}</p>
                    </div>
                    <span class="student-detail-section-count">${count} ${count === 1 ? kind : `${kind}s`}</span>
                </div>
                <div class="student-detail-record-list">${listHtml}</div>
            </section>
            <aside class="student-detail-record-detail-panel">
                ${detailHtml}
            </aside>
        </div>
    `;
}

function renderIncidentListButton(incident, isSelected) {
    const label = incident.roomWide
        ? `Room-wide: ${incident.incidentType || "Emergency"}`
        : (incident.incidentType || "Reported emergency");
    return `
        <button type="button" class="student-detail-record-button ${isSelected ? "is-selected" : ""}" data-record-kind="incident" data-record-key="${escapeHtml(incident.key)}">
            <span class="student-detail-record-marker ${incident.status === "Resolved" ? "is-good" : "is-danger"}"></span>
            <span class="student-detail-record-main">
                <span class="student-detail-record-title">${escapeHtml(label)}</span>
                <span class="student-detail-record-sub">${escapeHtml(incident.incidentNumber || "No incident number")} · ${escapeHtml(incident.status || "--")}</span>
            </span>
            <span class="student-detail-record-time">${formatFullDateTime(incident.timestamp)}</span>
        </button>
    `;
}

function renderIncidentDetailCard(incident) {
    if (!incident) {
        return renderStudentDetailEmptyCard("Select an incident record", "Choose an incident from the list to see the reporter, location, status, and description.");
    }

    const involvedLabel = incident.roomWide
        ? "Everyone in the reported area"
        : (incident.studentName || resolveStudentName(incident.studentId) || "Not specified");
    const reporterLabel = incident.reporterName || resolveStudentName(incident.reporterId) || "Not recorded";
    const locationLabel = incident.classroom ? displayFacilityName(incident.classroom) : "Not specified";

    return `
        <div class="student-detail-record-card">
            <div class="student-detail-record-card-head">
                <div>
                    <p class="student-detail-record-kicker">Incident Detail</p>
                    <h3>${escapeHtml(incident.incidentType || (incident.roomWide ? "Room-wide emergency" : "Emergency report"))}</h3>
                </div>
                <span class="student-detail-record-badge ${incident.status === "Resolved" ? "is-good" : "is-danger"}">${escapeHtml(incident.status || "--")}</span>
            </div>
            <dl class="student-detail-record-meta-grid">
                <div><dt>Incident No.</dt><dd>${escapeHtml(incident.incidentNumber || "--")}</dd></div>
                <div><dt>Reported On</dt><dd>${escapeHtml(formatFullDateTime(incident.timestamp))}</dd></div>
                <div><dt>Reported By</dt><dd>${escapeHtml(reporterLabel)}</dd></div>
                <div><dt>Student Involved</dt><dd>${escapeHtml(involvedLabel)}</dd></div>
                <div><dt>Location</dt><dd>${escapeHtml(locationLabel)}</dd></div>
                <div><dt>Method</dt><dd>${escapeHtml(formatIdentificationMethodLabel(incident.identificationMethod, incident.roomWide))}</dd></div>
                <div><dt>Source</dt><dd>${escapeHtml(formatReportedViaLabel(incident.reportedVia))}</dd></div>
                <div><dt>Resolved At</dt><dd>${escapeHtml(incident.resolvedAt ? formatFullDateTime(incident.resolvedAt) : "Not yet resolved")}</dd></div>
            </dl>
            <div class="student-detail-record-note-block">
                <div class="student-detail-record-note-label">Description</div>
                <p>${escapeHtml(incident.description || "No additional description was submitted for this incident.")}</p>
            </div>
        </div>
    `;
}

function renderStudentDetailEmptyCard(title, body) {
    return `
        <div class="student-detail-empty-card">
            <p class="student-detail-record-kicker">Details</p>
            <h3>${escapeHtml(title)}</h3>
            <p>${escapeHtml(body)}</p>
        </div>
    `;
}

function isStudentDetailRecordSelected(kind, key) {
    return studentDetailSelection && studentDetailSelection.kind === kind && studentDetailSelection.key === String(key);
}

function syncStudentDetailSelection(activeTab, studentIncidents) {
    if (activeTab === "incidents") {
        const selectedExists = studentDetailSelection && studentDetailSelection.kind === "incident"
            && studentIncidents.some((record) => String(record.key) === String(studentDetailSelection.key));
        if (!selectedExists) {
            const first = studentIncidents[0] || null;
            studentDetailSelection = first ? { tab: activeTab, kind: "incident", key: String(first.key) } : null;
        }
        return;
    }
    studentDetailSelection = null;
}

function formatStudentSectionLabel(student) {
    const section = sectionsState[student.sectionId] || null;
    if (!section) return "--";
    return `${section.gradeName || "--"} · ${section.name}`;
}

function formatFullDateTime(timestamp) {
    if (!timestamp) return "--";
    return new Date(timestamp).toLocaleString("en-PH", {
        timeZone: "Asia/Manila",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function resolveStudentName(studentId) {
    if (!studentId || !studentsState[studentId]) return "";
    return studentFullName(studentsState[studentId]);
}

function formatIdentificationMethodLabel(method, roomWide) {
    if (roomWide || method === "room-wide") return "Room-wide report";
    if (method === "qr") return "QR code";
    if (method === "manual-lrn") return "Manual LRN";
    if (method === "logged-in-account") return "Logged-in student account";
    return "Not recorded";
}

function formatReportedViaLabel(reportedVia) {
    if (reportedVia === "student-app") return "Student Web App";
    if (reportedVia === "admin-dashboard") return "Admin Dashboard";
    return reportedVia || "System";
}

function folderIconSvg(kind) {
    if (kind === 'section') {
        return '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3.5 7a2 2 0 0 1 2-2h4.6c.6 0 1.18.25 1.59.68l1.1 1.14c.22.23.52.36.84.36h4.87a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M7.5 12h9" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3.5 7a2 2 0 0 1 2-2h4.6c.6 0 1.18.25 1.59.68l1.1 1.14c.22.23.52.36.84.36h4.87a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M8 12h5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="M10.5 9.5V14.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
}

/* ==========================================================================
   QR MODAL (LRN-only payload, matches astig's StudentQrModal.tsx approach —
   ported to plain JS + the qrcode UMD build instead of npm/React)
========================================================================== */
function setupQrModal() {
    const modal = document.getElementById("student-qr-modal");
    const closeBtn = document.getElementById("qr-modal-close");
    const downloadBtn = document.getElementById("btn-qr-download");

    if (closeBtn) closeBtn.addEventListener("click", closeQrModal);
    if (modal) {
        modal.addEventListener("click", (event) => {
            if (event.target === modal) closeQrModal();
        });
    }
    if (downloadBtn) downloadBtn.addEventListener("click", downloadCurrentQr);
}

let currentQrDataUrl = null;
let currentQrStudent = null;

async function openQrModal(studentId) {
    const student = studentsState[studentId];
    if (!student) return;

    currentQrStudent = student;
    currentQrDataUrl = null;

    document.getElementById("qr-modal-student-name").textContent = studentFullName(student);
    document.getElementById("qr-modal-student-lrn").textContent = `LRN: ${student.lrn}`;

    const frame = document.getElementById("qr-canvas-frame");
    frame.innerHTML = '<p class="qr-status-text">Generating QR code...</p>';

    document.getElementById("student-qr-modal").classList.remove("hidden");

    if (typeof window.QRCode === "undefined") {
        frame.innerHTML = '<p class="qr-status-text">QR library failed to load.</p>';
        return;
    }

    try {
        const canvas = document.createElement("canvas");
        await window.QRCode.toCanvas(canvas, student.lrn, {
            width: 500,
            margin: 2,
            errorCorrectionLevel: "H"
        });

        // qrcode's toCanvas() sets its own inline width/height style on the
        // canvas (to keep it crisp at the pixel size it just drew), which
        // beats the .qr-canvas-frame canvas rule in students.css since
        // inline styles win over stylesheets. Clear that inline sizing so
        // the stylesheet's 240x240 display size (the actual 500x500 canvas
        // stays intentionally full-res for the downloaded file) takes over.
        canvas.style.width = "";
        canvas.style.height = "";

        frame.innerHTML = "";
        frame.appendChild(canvas);
        currentQrDataUrl = canvas.toDataURL("image/jpeg", 0.95);
    } catch (error) {
        console.error("Failed to generate student QR code:", error);
        frame.innerHTML = '<p class="qr-status-text">Unable to generate the QR code.</p>';
    }
}

function closeQrModal() {
    document.getElementById("student-qr-modal").classList.add("hidden");
    currentQrDataUrl = null;
    currentQrStudent = null;
}

function downloadCurrentQr() {
    if (!currentQrDataUrl || !currentQrStudent) return;

    const namePart = [currentQrStudent.firstName, currentQrStudent.middleName, currentQrStudent.lastName, currentQrStudent.extension]
        .filter((v) => v && String(v).trim())
        .map((v) => String(v).trim().replace(/\s+/g, "-").replace(/[^a-zA-Z0-9-]/g, ""))
        .join("-");

    const link = document.createElement("a");
    link.href = currentQrDataUrl;
    link.download = `${namePart || currentQrStudent.lrn}.jpg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

/* ==========================================================================
   UTIL
========================================================================== */
function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

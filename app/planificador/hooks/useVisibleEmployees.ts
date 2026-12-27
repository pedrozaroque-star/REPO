/**
 * @module app/planificador/hooks/useVisibleEmployees
 * @description Filtra y ordena la lista visible de empleados para el Planificador semanal de Tacos Gavilan.
 * @businessRules
 * - Muestra siempre a cualquier empleado que tenga al menos un turno en la semana activa (incluidos prestados o inactivos).
 * - Los empleados activos sin turnos solo se muestran si tienen un rol operativo permitido en Toast.
 * - Ordena por peso de rol (`Manager -> AM -> PM`, donde el turno PM comienza a las 5:00 PM en `America/Los_Angeles`).
 * @dataFlow
 * `employees` + `shifts` + `jobs` -> `visibleEmployees`
 * @notes
 * - [2026-11-27] Normalizadas las comparaciones de `employee_id` con `String(...)` para evitar desajustes de tipo.
 * - [2026-12-27] Usa `resolveEmployeePrimaryRoleTitle` para resolver puesto dominante de la semana y perfil completo de Toast (`job_references` + `wage_data`) en lugar de solo `job_references[0]`.
 */

import { useMemo } from 'react'
import { Employee, Shift, Job } from '../lib/types'
import { getRoleWeight, resolveEmployeePrimaryRoleTitle } from '../lib/utils'

export function useVisibleEmployees(employees: Employee[], shifts: Shift[], jobs: Job[]) {
    return useMemo(() => {
        // Roles we want to show for Active employees (without shifts)
        const ALLOWED_ROLES = ['manager', 'shift', 'cook', 'cocinero', 'cashier', 'cajero', 'prep', 'taquero', 'assistant', 'asst'];

        const filtered = employees.filter(emp => {
            // 1. ALWAYS SHOW if they have a shift this week
            const hasShift = shifts.some(s => !s.is_open && s.employee_id && String(s.employee_id) === String(emp.id));
            if (hasShift) return true;

            // 2. If no shift, ONLY SHOW if NOT deleted AND has a relevant role
            if (emp.deleted) return false;

            // Check roles
            const empJobGuids = new Set<string>();
            if (emp.job_references && Array.isArray(emp.job_references)) {
                emp.job_references.forEach((r: any) => empJobGuids.add(r.guid));
            }
            if (emp.wage_data && Array.isArray(emp.wage_data)) {
                emp.wage_data.forEach((w: any) => empJobGuids.add(w.job_guid));
            }

            let hasAllowedRole = false;
            for (const guid of empJobGuids) {
                const job = jobs.find(j => j.guid === guid || j.id === guid);
                if (job && job.title) {
                    const titleLower = job.title.toLowerCase();
                    if (ALLOWED_ROLES.some(role => titleLower.includes(role))) {
                        hasAllowedRole = true;
                        break;
                    }
                }
            }

            return hasAllowedRole;
        });

        // 3. SORT by Role Weight (Manager -> AM -> PM) using dominant weekly role / Toast profile fallback
        return filtered.sort((a, b) => {
            const shiftsA = shifts.filter(s => !s.is_open && s.employee_id && String(s.employee_id) === String(a.id));
            const shiftsB = shifts.filter(s => !s.is_open && s.employee_id && String(s.employee_id) === String(b.id));

            const titleA = resolveEmployeePrimaryRoleTitle(a, shiftsA, jobs);
            const titleB = resolveEmployeePrimaryRoleTitle(b, shiftsB, jobs);

            const weightA = getRoleWeight(titleA, shiftsA);
            const weightB = getRoleWeight(titleB, shiftsB);

            if (weightA !== weightB) return weightA - weightB;

            // Secondary sort by name
            return (a.chosen_name || a.first_name || '').localeCompare(b.chosen_name || b.first_name || '');
        });
    }, [employees, shifts, jobs]);
}

import type { Vec3 } from 'vec3'

/** The box an agent must stay in, in block coordinates, edges included. */
export interface Area {
  min: { x: number; y?: number | undefined; z: number }
  max: { x: number; y?: number | undefined; z: number }
}

export function inArea(area: Area | undefined, p: { x: number; y: number; z: number }): boolean {
  if (!area) return true
  return (['x', 'y', 'z'] as const).every((axis) => {
    const v = Math.floor(p[axis])
    return v >= (area.min[axis] ?? -Infinity) && v <= (area.max[axis] ?? Infinity)
  })
}

export function describeArea({ min, max }: Area): string {
  const height = min.y !== undefined || max.y !== undefined ? `, y ${min.y ?? 'any'} to ${max.y ?? 'any'}` : ''
  return `x ${min.x} to ${max.x}, z ${min.z} to ${max.z}${height}`
}

/**
 * Pathfinder cost for stepping on a block. It only rejects moves costing more than 100.
 * A bot that is already outside is left free to walk back.
 */
export function stepPenalty(area: Area, from: Vec3, block: Vec3): number {
  if (!inArea(area, from)) return 0
  // The pathfinder also asks about the floor and head blocks, so allow one block of height.
  return [0, -1, 1].some((dy) => inArea(area, block.offset(0, dy, 0))) ? 0 : 1000
}

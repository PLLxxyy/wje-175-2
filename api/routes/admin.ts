import { Router, type Request, type Response } from 'express'
import db from '../db.js'
import { auth } from '../middleware/auth.js'

const router = Router()

router.use(auth, (req: Request, res: Response, next) => {
  if (req.user!.role !== 'admin') {
    res.status(403).json({ success: false, error: '无权访问' })
    return
  }
  next()
})

router.get('/stats', (_req: Request, res: Response): void => {
  const today = new Date().toISOString().split('T')[0]

  const todayCount = (db.prepare(
    `SELECT COUNT(*) as count FROM appointments WHERE date = ?`
  ).get(today) as any).count

  const weekDates: string[] = []
  for (let i = 6; i >= 0; i--) {
    const d = new Date()
    d.setDate(d.getDate() - i)
    weekDates.push(d.toISOString().split('T')[0])
  }

  const weekTrend = weekDates.map(date => {
    const count = (db.prepare(
      `SELECT COUNT(*) as count FROM appointments WHERE date = ?`
    ).get(date) as any).count
    return { date, count }
  })

  const departmentStats = db.prepare(
    `SELECT dept.id, dept.name, COUNT(a.id) as count
     FROM departments dept
     LEFT JOIN appointments a ON dept.id = a.department_id
     GROUP BY dept.id
     ORDER BY count DESC`
  ).all()

  const doctorWorkload = db.prepare(
    `SELECT d.id, u.name, d.title, COUNT(a.id) as count
     FROM doctors d
     JOIN users u ON d.user_id = u.id
     LEFT JOIN appointments a ON d.id = a.doctor_id
     GROUP BY d.id
     ORDER BY count DESC`
  ).all()

  const topDepartments = db.prepare(
    `SELECT dept.id, dept.name, COUNT(a.id) as count
     FROM departments dept
     LEFT JOIN appointments a ON dept.id = a.department_id
     GROUP BY dept.id
     ORDER BY count DESC`
  ).all()

  res.json({
    success: true,
    data: {
      todayCount,
      weekTrend,
      departmentStats,
      doctorWorkload,
      topDepartments,
    },
  })
})

router.get('/schedules', (req: Request, res: Response): void => {
  const { doctorId, weekStart } = req.query

  let sql = `SELECT s.*, u.name as doctor_name, d.title as doctor_title
             FROM schedules s
             JOIN doctors d ON s.doctor_id = d.id
             JOIN users u ON d.user_id = u.id
             WHERE 1=1`
  const params: any[] = []

  if (doctorId) {
    sql += ' AND s.doctor_id = ?'
    params.push(doctorId)
  }

  if (weekStart) {
    const endDate = new Date(weekStart as string)
    endDate.setDate(endDate.getDate() + 6)
    sql += ' AND s.date >= ? AND s.date <= ?'
    params.push(weekStart, endDate.toISOString().split('T')[0])
  }

  sql += ' ORDER BY s.date, s.time_slot'

  const schedules = db.prepare(sql).all(...params)
  res.json({ success: true, data: schedules })
})

router.post('/schedules', (req: Request, res: Response): void => {
  const { doctorId, date, slots } = req.body

  if (!doctorId || !date || !slots || !Array.isArray(slots)) {
    res.status(400).json({ success: false, error: '请填写完整排班信息' })
    return
  }

  db.transaction(() => {
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO schedules (doctor_id, date, time_slot, capacity) VALUES (?, ?, ?, ?)`
    )
    for (const slot of slots) {
      if (slot.time && slot.capacity) {
        upsert.run(doctorId, date, slot.time, slot.capacity)
      }
    }
  })()

  const schedules = db.prepare(
    'SELECT * FROM schedules WHERE doctor_id = ? AND date = ? ORDER BY time_slot'
  ).all(doctorId, date)

  res.json({ success: true, data: schedules })
})

function assembleTemplateWithSlots(template: any, slots: any[]) {
  const configMap = new Map<number, { day_of_week: number; slots: any[] }>()
  for (const slot of slots) {
    if (!configMap.has(slot.day_of_week)) {
      configMap.set(slot.day_of_week, { day_of_week: slot.day_of_week, slots: [] })
    }
    configMap.get(slot.day_of_week)!.slots.push({
      time_slot: slot.time_slot,
      capacity: slot.capacity,
    })
  }
  const config = Array.from(configMap.values()).sort((a, b) => a.day_of_week - b.day_of_week)
  return {
    id: template.id,
    name: template.name,
    description: template.description ?? undefined,
    is_default: template.is_default === 1,
    created_at: template.created_at,
    config,
  }
}

router.get('/schedule-templates', (_req: Request, res: Response): void => {
  const templates = db.prepare(
    'SELECT * FROM schedule_templates ORDER BY is_default DESC, created_at DESC'
  ).all() as any[]

  const allSlots = db.prepare(
    'SELECT * FROM schedule_template_slots ORDER BY day_of_week, time_slot'
  ).all() as any[]

  const slotMap = new Map<number, any[]>()
  for (const slot of allSlots) {
    if (!slotMap.has(slot.template_id)) {
      slotMap.set(slot.template_id, [])
    }
    slotMap.get(slot.template_id)!.push(slot)
  }

  const result = templates.map(t => assembleTemplateWithSlots(t, slotMap.get(t.id) || []))
  res.json({ success: true, data: result })
})

router.get('/schedule-templates/:id', (req: Request, res: Response): void => {
  const templateId = Number(req.params.id)

  const template = db.prepare(
    'SELECT * FROM schedule_templates WHERE id = ?'
  ).get(templateId) as any

  if (!template) {
    res.status(404).json({ success: false, error: '模板不存在' })
    return
  }

  const slots = db.prepare(
    'SELECT * FROM schedule_template_slots WHERE template_id = ? ORDER BY day_of_week, time_slot'
  ).all(templateId) as any[]

  res.json({ success: true, data: assembleTemplateWithSlots(template, slots) })
})

router.post('/schedule-templates', (req: Request, res: Response): void => {
  const { name, description, is_default, config } = req.body

  if (!name || !config || !Array.isArray(config)) {
    res.status(400).json({ success: false, error: '请填写完整模板信息' })
    return
  }

  const result = db.transaction(() => {
    if (is_default) {
      db.prepare('UPDATE schedule_templates SET is_default = 0 WHERE is_default = 1').run()
    }

    const insertTemplate = db.prepare(
      'INSERT INTO schedule_templates (name, description, is_default) VALUES (?, ?, ?)'
    )
    const templateResult = insertTemplate.run(
      name,
      description ?? null,
      is_default ? 1 : 0
    )
    const templateId = Number(templateResult.lastInsertRowid)

    const insertSlot = db.prepare(
      'INSERT INTO schedule_template_slots (template_id, day_of_week, time_slot, capacity) VALUES (?, ?, ?, ?)'
    )
    for (const dayConfig of config) {
      if (dayConfig.day_of_week == null || !Array.isArray(dayConfig.slots)) continue
      for (const slot of dayConfig.slots) {
        if (slot.time_slot && slot.capacity != null) {
          insertSlot.run(templateId, dayConfig.day_of_week, slot.time_slot, slot.capacity)
        }
      }
    }

    return templateId
  })()

  const template = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(result) as any
  const slots = db.prepare(
    'SELECT * FROM schedule_template_slots WHERE template_id = ? ORDER BY day_of_week, time_slot'
  ).all(result) as any[]

  res.json({ success: true, data: assembleTemplateWithSlots(template, slots) })
})

router.put('/schedule-templates/:id', (req: Request, res: Response): void => {
  const templateId = Number(req.params.id)
  const { name, description, is_default, config } = req.body

  const existing = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(templateId) as any
  if (!existing) {
    res.status(404).json({ success: false, error: '模板不存在' })
    return
  }

  db.transaction(() => {
    if (is_default) {
      db.prepare('UPDATE schedule_templates SET is_default = 0 WHERE is_default = 1').run()
    }

    db.prepare(
      'UPDATE schedule_templates SET name = ?, description = ?, is_default = ? WHERE id = ?'
    ).run(
      name ?? existing.name,
      description ?? existing.description,
      is_default ? 1 : (is_default === false ? 0 : existing.is_default),
      templateId
    )

    if (config && Array.isArray(config)) {
      db.prepare('DELETE FROM schedule_template_slots WHERE template_id = ?').run(templateId)

      const insertSlot = db.prepare(
        'INSERT INTO schedule_template_slots (template_id, day_of_week, time_slot, capacity) VALUES (?, ?, ?, ?)'
      )
      for (const dayConfig of config) {
        if (dayConfig.day_of_week == null || !Array.isArray(dayConfig.slots)) continue
        for (const slot of dayConfig.slots) {
          if (slot.time_slot && slot.capacity != null) {
            insertSlot.run(templateId, dayConfig.day_of_week, slot.time_slot, slot.capacity)
          }
        }
      }
    }
  })()

  const template = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(templateId) as any
  const slots = db.prepare(
    'SELECT * FROM schedule_template_slots WHERE template_id = ? ORDER BY day_of_week, time_slot'
  ).all(templateId) as any[]

  res.json({ success: true, data: assembleTemplateWithSlots(template, slots) })
})

router.delete('/schedule-templates/:id', (req: Request, res: Response): void => {
  const templateId = Number(req.params.id)

  const existing = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(templateId) as any
  if (!existing) {
    res.status(404).json({ success: false, error: '模板不存在' })
    return
  }

  db.prepare('DELETE FROM schedule_templates WHERE id = ?').run(templateId)
  res.json({ success: true, data: { id: templateId } })
})

router.post('/schedule-templates/generate', (req: Request, res: Response): void => {
  const { template_id, start_date, end_date, overwrite_existing } = req.body

  if (!template_id || !start_date || !end_date) {
    res.status(400).json({ success: false, error: '请提供模板ID和日期范围' })
    return
  }

  const start = new Date(start_date)
  const end = new Date(end_date)
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    res.status(400).json({ success: false, error: '日期格式无效' })
    return
  }
  if (start > end) {
    res.status(400).json({ success: false, error: '开始日期不能晚于结束日期' })
    return
  }

  const template = db.prepare('SELECT * FROM schedule_templates WHERE id = ?').get(template_id) as any
  if (!template) {
    res.status(404).json({ success: false, error: '模板不存在' })
    return
  }

  const slots = db.prepare(
    'SELECT * FROM schedule_template_slots WHERE template_id = ? ORDER BY day_of_week, time_slot'
  ).all(template_id) as any[]

  if (slots.length === 0) {
    res.status(400).json({ success: false, error: '模板未配置时段' })
    return
  }

  const allDoctors = db.prepare('SELECT id FROM doctors').all() as { id: number }[]
  if (allDoctors.length === 0) {
    res.status(400).json({ success: false, error: '系统中暂无医生' })
    return
  }

  const slotsByDay = new Map<number, any[]>()
  for (const slot of slots) {
    if (!slotsByDay.has(slot.day_of_week)) {
      slotsByDay.set(slot.day_of_week, [])
    }
    slotsByDay.get(slot.day_of_week)!.push(slot)
  }

  const { generated, skipped } = db.transaction(() => {
    const upsertSchedule = db.prepare(
      'INSERT OR REPLACE INTO schedules (doctor_id, date, time_slot, capacity) VALUES (?, ?, ?, ?)'
    )
    const checkExisting = db.prepare(
      'SELECT COUNT(*) as count FROM schedules WHERE doctor_id = ? AND date = ? AND time_slot = ?'
    )

    let generatedCount = 0
    let skippedCount = 0

    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0]
      const dayOfWeek = d.getDay()
      const daySlots = slotsByDay.get(dayOfWeek)

      if (!daySlots || daySlots.length === 0) continue

      for (const doctor of allDoctors) {
        for (const slot of daySlots) {
          if (!overwrite_existing) {
            const existing = checkExisting.get(doctor.id, dateStr, slot.time_slot) as { count: number }
            if (existing.count > 0) {
              skippedCount++
              continue
            }
          }
          upsertSchedule.run(doctor.id, dateStr, slot.time_slot, slot.capacity)
          generatedCount++
        }
      }
    }

    return { generated: generatedCount, skipped: skippedCount }
  })()

  const daysDiff = Math.floor((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1
  res.json({
    success: true,
    data: {
      template_id,
      start_date,
      end_date,
      days_count: daysDiff,
      doctors_count: allDoctors.length,
      generated_count: generated,
      skipped_count: skipped,
    },
  })
})

export default router

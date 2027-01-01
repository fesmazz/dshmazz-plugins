/**
 * An agent whose context offers the DSH skill registry, as far as the plugin
 * uses it: `register` checks what `dsh-skill` of release 0.2.2-rc.5 checks and
 * `list` returns the skills that DSH already knows.
 */

const DSH_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function fakeAgent(known = []) {
  const registered = []
  const skills = {
    list: async () => [...known, ...registered],
    register(skill) {
      if (!DSH_NAME.test(skill.name)) throw new Error('invalid skill name')
      if (skill.description.length === 0) throw new Error('description required')
      registered.push({ ...skill })
      return () => {}
    },
  }
  return { ctx: { skills }, registered }
}

import * as segment from './segment'
import * as patrol from './patrol'
import * as finding from './finding'
import * as leak from './leak'
import * as pressure from './pressure'
import * as corrosion from './corrosion'
import * as repair from './repair'
import * as cathodic from './cathodic'
import * as valve from './valve'
import * as marker from './marker'
import * as crossing from './crossing'
import * as rightofway from './rightofway'
import * as coating from './coating'
import * as pigging from './pigging'
import * as drill from './drill'
import * as permit from './permit'
import * as contractor from './contractor'
import * as turnover from './turnover'

const DOMAINS = {
  segment,
  patrol,
  finding,
  leak,
  pressure,
  corrosion,
  repair,
  cathodic,
  valve,
  marker,
  crossing,
  rightofway,
  coating,
  pigging,
  drill,
  permit,
  contractor,
  turnover,
}

export function domainFor(key: string) {
  const domain = DOMAINS[key as keyof typeof DOMAINS]
  if (!domain) throw new Error(`没有登记名为 ${key} 的本地领域模块`)
  return domain
}

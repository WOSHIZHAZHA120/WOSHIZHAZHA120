import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import { generate, parse, walk } from 'css-tree'
import {
	chunk,
	isNil,
	isNotNil,
	maxBy,
	orderBy,
	range,
	sum,
	sumBy,
	uniqBy
} from 'es-toolkit'
import gql from 'graphql-tag'
import { escape as encode } from 'he'
import { common, createLowlight } from 'lowlight'
import { Octokit } from 'octokit'
import sortKeys from 'sort-keys'

const TOP_COUNT = Number(process.env.TOP_N ?? 10)
const LOGIN = process.env.GITHUB_LOGIN ?? process.env.GITHUB_REPOSITORY_OWNER
const TOKEN = process.env.GITHUB_TOKEN
const OUTPUT_PNG_PATH = process.env.OUTPUT_PNG_PATH ?? '_generated/_.png'
const OUTPUT_JSON_PATH = process.env.OUTPUT_JSON_PATH ?? '_generated/_.json'

if (isNil(LOGIN) || isNil(TOKEN)) {
	throw new Error(
		'GITHUB_LOGIN (or GITHUB_REPOSITORY_OWNER) and GITHUB_TOKEN are required'
	)
}

const octokit = new Octokit({
	auth: TOKEN
})

const toGraphqlString = (document) => {
	return document.loc.source.body
}

const METADATA_QUERY = gql`
	query Metadata($login: String!) {
		user(login: $login) {
			createdAt
			followers {
				totalCount
			}
			following {
				totalCount
			}
			gists {
				totalCount
			}
			issues {
				totalCount
			}
			issuesClosed: issues(states: CLOSED) {
				totalCount
			}
			issuesOpen: issues(states: OPEN) {
				totalCount
			}
			organizations {
				totalCount
			}
			prClosed: pullRequests(states: CLOSED) {
				totalCount
			}
			prMerged: pullRequests(states: MERGED) {
				totalCount
			}
			prOpen: pullRequests(states: OPEN) {
				totalCount
			}
			pullRequests {
				totalCount
			}
			sponsorshipsAsMaintainer {
				totalCount
			}
			sponsorshipsAsSponsor {
				totalCount
			}
			starredRepositories {
				totalCount
			}
		}
	}
`

const REPOSITORY_FIELDS = `
	nameWithOwner
	isPrivate
	primaryLanguage { name }
	stargazerCount
	forkCount`

const findRole = (repository) => {
	const nameParts = repository.nameWithOwner.split('/')

	return octokit.rest.repos
		.listContributors({
			anon: '1',
			owner: nameParts[0],
			per_page: 100,
			repo: nameParts[1]
		})
		.then(
			({ data }) => {
				const contributors = data === '' ? [] : data

				if (
					contributors.length === 0 ||
					contributors[0].type !== 'User' ||
					contributors[0].login.toLowerCase() !== LOGIN.toLowerCase()
				) {
					return null
				}

				return contributors.length === 1 ? 'owner' : 'lead'
			},
			(error) => {
				const unavailable =
					error.status === 404 ||
					error.status === 451 ||
					(error.status === 403 &&
						error.message.toLowerCase().includes('too large'))

				if (unavailable) {
					return null
				}

				throw error
			}
		)
}

const fetchMetadata = async () => {
	const { user } = await octokit.graphql(toGraphqlString(METADATA_QUERY), {
		login: LOGIN
	})

	return user
}

const fetchMergedPullRequestRepositories = async () => {
	const { user } = await octokit.graphql.paginate(
		toGraphqlString(gql`
query MergedPullRequestRepositories($login: String!, $cursor: String) {
	user(login: $login) {
		pullRequests(first: 100, after: $cursor, states: MERGED, orderBy: {field: CREATED_AT, direction: DESC}) {
			pageInfo { hasNextPage endCursor }
			nodes { number repository {${REPOSITORY_FIELDS}} }
		}
	}
}`),
		{
			login: LOGIN
		}
	)

	const repositoriesByName = new Map()

	for (const pullRequest of user.pullRequests.nodes) {
		if (!repositoriesByName.has(pullRequest.repository.nameWithOwner)) {
			repositoriesByName.set(pullRequest.repository.nameWithOwner, {
				...pullRequest.repository,
				latestRef: `#${pullRequest.number}`
			})
		}
	}

	return [
		...repositoriesByName.values()
	]
}

const sortRepositoriesByStarCount = (repositories) => {
	return orderBy(
		repositories,
		[
			'stargazerCount'
		],
		[
			'desc'
		]
	)
}

const fetchRepositories = async (years) => {
	const contributed = await fetchMergedPullRequestRepositories()

	const committed = uniqBy(
		years.flatMap((yearContributions) => {
			return yearContributions.commitContributionsByRepository.map(
				(commitContribution) => {
					return commitContribution.repository
				}
			)
		}),
		(repository) => {
			return repository.nameWithOwner
		}
	)

	const repositories = sortRepositoriesByStarCount(committed)

	const roles = []

	for (const batch of chunk(repositories, 10)) {
		roles.push(...(await Promise.all(batch.map(findRole))))
	}

	const maintainedRepositories = sortRepositoriesByStarCount(
		repositories
			.map((repository, index) => {
				return {
					...repository,
					role: roles[index]
				}
			})
			.filter((repository) => {
				return isNotNil(repository.role)
			})
	)

	const maintainedNames = new Set(
		maintainedRepositories.map((repository) => {
			return repository.nameWithOwner
		})
	)

	const contributedRepositories = sortRepositoriesByStarCount(
		contributed.filter((repository) => {
			return !maintainedNames.has(repository.nameWithOwner)
		})
	)

	return {
		contributedRepositories,
		maintainedRepositories
	}
}

const COLLECTION = `
	totalCommitContributions
	totalPullRequestReviewContributions
	restrictedContributionsCount
	commitContributionsByRepository(maxRepositories: 100) {
		contributions { totalCount }
		repository {${REPOSITORY_FIELDS}
			languages(first: 10, orderBy: {field: SIZE, direction: DESC}) { edges { size node { name } } } }
	}
	contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }`

const fetchContributions = async (createdAt) => {
	const now = new Date()
	const currentYear = now.getUTCFullYear()
	const years = range(new Date(createdAt).getUTCFullYear(), currentYear + 1)

	const results = []

	for (const batch of chunk(years, 5)) {
		const body = batch
			.map((year) => {
				const rangeEnd =
					year === currentYear
						? now.toISOString()
						: `${year}-12-31T23:59:59Z`

				return `y${year}: contributionsCollection(from: "${year}-01-01T00:00:00Z", to: "${rangeEnd}") {${COLLECTION}}`
			})
			.join('\n')

		const { user } = await octokit.graphql(
			toGraphqlString(
				gql`query Contributions($login: String!) { user(login: $login) { ${body} } }`
			),
			{
				login: LOGIN
			}
		)

		results.push(
			...batch.map((year) => {
				return {
					...user[`y${year}`],
					year
				}
			})
		)
	}

	return results
}

const streaks = (days) => {
	let run = null

	const runs = []

	for (const day of days) {
		if (day.count === 0) {
			run = null
		} else if (isNil(run)) {
			run = {
				days: 1,
				from: day.date,
				to: day.date
			}

			runs.push(run)
		} else {
			run.days++
			run.to = day.date
		}
	}

	let liveEnd = null

	const lastDay = days.at(-1)
	const previousDay = days.at(-2)

	if (isNotNil(lastDay) && lastDay.count > 0) {
		liveEnd = lastDay.date
	} else if (isNotNil(previousDay)) {
		liveEnd = previousDay.date
	}

	const lastRun = runs.at(-1)
	const liveRun = isNotNil(lastRun) && lastRun.to === liveEnd ? lastRun : null
	const longestRun = maxBy(runs, (streakRun) => {
		return streakRun.days
	})

	return {
		current: {
			dayCount: isNotNil(liveRun) ? liveRun.days : 0,
			from: isNotNil(liveRun) ? liveRun.from : null
		},
		longest: {
			dayCount: isNotNil(longestRun) ? longestRun.days : 0,
			from: isNotNil(longestRun) ? longestRun.from : null,
			to: isNotNil(longestRun) ? longestRun.to : null
		}
	}
}

const stylesheet = parse(
	readFileSync(
		fileURLToPath(import.meta.resolve('highlight.js/styles/ir-black.css')),
		'utf8'
	)
)

const colors = {}

walk(stylesheet, {
	enter(node) {
		if (node.type !== 'Rule') {
			return
		}

		let color = null

		node.block.children.forEach((declaration) => {
			if (
				declaration.type === 'Declaration' &&
				declaration.property === 'color'
			) {
				color = generate(declaration.value).trim()
			}
		})

		if (isNil(color)) {
			return
		}

		node.prelude.children.forEach((selector) => {
			const selectorText = generate(selector)

			colors[
				selectorText.startsWith('.')
					? selectorText.slice(1)
					: selectorText
			] = color
		})
	},
	visit: 'Rule'
})

const FOREGROUND_COLOR = colors.hljs
const FONT_FILE = fileURLToPath(
	new URL('./assets/CascadiaCode-Regular.ttf', import.meta.url)
)
const lowlight = createLowlight(common)

const tokenize = (code) => {
	const lines = [
		[]
	]

	const walkNode = (node, inherited) => {
		if (node.type === 'text') {
			node.value.split('\n').forEach((text, index) => {
				if (index > 0) {
					lines.push([])
				}

				if (text.length > 0) {
					lines.at(-1).push({
						color: inherited,
						text
					})
				}
			})

			return
		}

		const color =
			(isNotNil(node.properties) ? (node.properties.className ?? []) : [])
				.map((className) => {
					return colors[className]
				})
				.find(isNotNil) ?? inherited

		for (const child of node.children) {
			walkNode(child, color)
		}
	}

	walkNode(lowlight.highlight('javascript', code), FOREGROUND_COLOR)

	return lines
}

const toSvg = (code) => {
	const FONT_SIZE = 14
	const CHARACTER_WIDTH = (FONT_SIZE * 1200) / 2048
	const LINE_HEIGHT = 20
	const PADDING = 24

	const lines = tokenize(code)
	const columnCount = Math.max(
		...code.split('\n').map((line) => {
			return line.length
		})
	)
	const width = Math.ceil(PADDING * 2 + columnCount * CHARACTER_WIDTH)
	const height = PADDING * 2 + lines.length * LINE_HEIGHT

	const rows = lines.map((tokens, index) => {
		let column = 0

		const spans = tokens.map(({ color, text }) => {
			const offsetX = (PADDING + column * CHARACTER_WIDTH).toFixed(2)

			column += text.length

			return `<text x="${offsetX}" y="${PADDING + index * LINE_HEIGHT + FONT_SIZE}" fill="${color}">${encode(text)}</text>`
		})

		return spans.join('')
	})

	return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Cascadia Code" font-size="${FONT_SIZE}" xml:space="preserve">${rows.join('')}</svg>`
}

const main = async () => {
	const metadata = await fetchMetadata()
	const years = await fetchContributions(metadata.createdAt)
	const { maintainedRepositories, contributedRepositories } =
		await fetchRepositories(years)
	const currentYearLabel = String(years.at(-1).year)

	const days = orderBy(
		uniqBy(
			years.flatMap((yearContributions) => {
				return yearContributions.contributionCalendar.weeks.flatMap(
					(week) => {
						return week.contributionDays.map((day) => {
							return {
								count: day.contributionCount,
								date: day.date
							}
						})
					}
				)
			}),
			(day) => {
				return day.date
			}
		),
		[
			'date'
		],
		[
			'asc'
		]
	)

	const summarize = (collections, periodDays) => {
		const sumField = (key) => {
			return sumBy(collections, (collection) => {
				return collection[key]
			})
		}

		const busiest = maxBy(periodDays, (day) => {
			return day.count
		})

		return {
			activeDayCount: periodDays.filter((day) => {
				return day.count > 0
			}).length,
			busiestDay:
				isNotNil(busiest) && busiest.count > 0
					? {
							contributionCount: busiest.count,
							date: busiest.date
						}
					: null,
			commitCount: sumField('totalCommitContributions'),
			contributionCount: sumBy(collections, (collection) => {
				return collection.contributionCalendar.totalContributions
			}),
			restrictedContributionCount: sumField(
				'restrictedContributionsCount'
			),
			reviewCount: sumField('totalPullRequestReviewContributions')
		}
	}

	const toRepositoryStats = (repository) => {
		return {
			...(isNotNil(repository.latestRef) &&
				isNil(repository.role) && {
					latestRef: repository.latestRef
				}),
			forkCount: repository.forkCount,
			language: isNotNil(repository.primaryLanguage)
				? repository.primaryLanguage.name
				: null,
			name: repository.nameWithOwner,
			...(isNotNil(repository.role) && {
				role: repository.role
			}),
			starCount: repository.stargazerCount
		}
	}

	const publicMaintained = maintainedRepositories.filter((repository) => {
		return !repository.isPrivate
	})

	const publicContributed = contributedRepositories.filter((repository) => {
		return !repository.isPrivate
	})

	const languageScores = {}

	for (const yearContributions of years) {
		for (const {
			contributions,
			repository
		} of yearContributions.commitContributionsByRepository) {
			const total = sumBy(repository.languages.edges, (edge) => {
				return edge.size
			})

			for (const edge of repository.languages.edges) {
				languageScores[edge.node.name] =
					(languageScores[edge.node.name] ?? 0) +
					(contributions.totalCount * edge.size) / total
			}
		}
	}

	const languageTotal = sum(Object.values(languageScores))

	const rankedLanguages = orderBy(
		Object.entries(languageScores),
		[
			1
		],
		[
			'desc'
		]
	).map(([name, score]) => {
		return [
			name,
			{
				estimatedCommitCount: Math.round(score),
				percentage: Math.round((score / languageTotal) * 10000) / 100
			}
		]
	})

	const GENERATED_AT = new Date().toISOString()

	const build = (limit) => {
		return {
			contributions: {
				byYear: Object.fromEntries(
					years.map((yearContributions) => {
						return [
							yearContributions.year,
							yearContributions.contributionCalendar
								.totalContributions
						]
					})
				),
				currentYear: summarize(
					[
						years.at(-1)
					],
					days.filter((day) => {
						return day.date.startsWith(currentYearLabel)
					})
				),
				total: summarize(years, days)
			},
			generatedAt: GENERATED_AT,
			issues: {
				closedCount: metadata.issuesClosed.totalCount,
				openCount: metadata.issuesOpen.totalCount,
				totalCount: metadata.issues.totalCount
			},
			languages: Object.fromEntries(rankedLanguages.slice(0, limit)),
			profile: {
				followerCount: metadata.followers.totalCount,
				followingCount: metadata.following.totalCount,
				gistCount: metadata.gists.totalCount,
				joinedAt: metadata.createdAt.slice(0, 10),
				organizationCount: metadata.organizations.totalCount,
				sponsorCount: metadata.sponsorshipsAsMaintainer.totalCount,
				sponsoringCount: metadata.sponsorshipsAsSponsor.totalCount,
				starredRepositoryCount: metadata.starredRepositories.totalCount
			},
			pullRequests: {
				closedCount: metadata.prClosed.totalCount,
				mergedCount: metadata.prMerged.totalCount,
				openCount: metadata.prOpen.totalCount,
				totalCount: metadata.pullRequests.totalCount
			},
			repos: {
				contributed: {
					privateCount:
						contributedRepositories.length -
						publicContributed.length,
					publicCount: publicContributed.length,
					top: publicContributed
						.slice(0, limit)
						.map(toRepositoryStats)
				},
				maintained: {
					forkCount: sumBy(publicMaintained, (repository) => {
						return repository.forkCount
					}),
					privateCount:
						maintainedRepositories.length - publicMaintained.length,
					publicCount: publicMaintained.length,
					starCount: sumBy(publicMaintained, (repository) => {
						return repository.stargazerCount
					}),
					top: publicMaintained.slice(0, limit).map(toRepositoryStats)
				}
			},
			streak: streaks(days)
		}
	}

	const stringify = (data) => {
		return JSON.stringify(
			sortKeys(data, {
				deep: true
			}),
			null,
			4
		)
	}

	const displayData = build(TOP_COUNT)
	const jsonData = build(Number.POSITIVE_INFINITY)
	const code = `const _ = ${stringify(displayData)};`

	mkdirSync(dirname(OUTPUT_PNG_PATH), {
		recursive: true
	})

	mkdirSync(dirname(OUTPUT_JSON_PATH), {
		recursive: true
	})

	writeFileSync(OUTPUT_JSON_PATH, stringify(jsonData))

	const png = new Resvg(toSvg(code), {
		fitTo: {
			mode: 'zoom',
			value: 2
		},
		font: {
			defaultFontFamily: 'Cascadia Code',
			fontFiles: [
				FONT_FILE
			],
			loadSystemFonts: false
		}
	})
		.render()
		.asPng()

	writeFileSync(OUTPUT_PNG_PATH, png)
}

await main()
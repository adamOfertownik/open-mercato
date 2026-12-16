import Link from 'next/link'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { Button } from '@open-mercato/ui/primitives/button'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import CustomersConfigurationSections from '../../../components/CustomersConfigurationSections'
import { resolveBackendReturnTo } from '@open-mercato/shared/lib/navigation/returnTo'

export default async function CustomersConfigurationPage({
  searchParams,
}: {
  searchParams?: { returnTo?: string | string[] }
}) {
  const { translate } = await resolveTranslations()
  const returnTo = typeof searchParams?.returnTo === 'string'
    ? resolveBackendReturnTo(searchParams.returnTo.trim(), '') || null
    : null

  return (
    <Page>
      <PageBody>
        <div className="space-y-8">
          {returnTo ? (
            <Button asChild variant="outline" size="sm">
              <Link href={returnTo}>
                {translate('common.back', 'Back')}
              </Link>
            </Button>
          ) : null}
          <CustomersConfigurationSections />
        </div>
      </PageBody>
    </Page>
  )
}
